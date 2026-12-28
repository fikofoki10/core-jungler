// Offline unit tests for the pure parts of the bot.
// Run: node test.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { floorToStep, decimalsOf, stdev, logReturns } from './lib/util.mjs';
import { signedRanks, capAndNormalise, computeWeights, DEFAULT_PLAN } from './lib/strategy.mjs';

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok ${name}`);
}

test('positionMap preserves positive close quantity for long and short', () => {
  const source = readFileSync(new URL('./bot.mjs', import.meta.url), 'utf8');
  const fn = source.match(/function positionMap\(positionsResponse\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(fn);
  const positionMap = runInNewContext(`(${fn})`, { baseOf: (s) => s });
  for (const qty of ['-669.72', '669.72', '-0.00001000']) {
    const position = positionMap({ items: [{ symbol: 'SOL', qty }] }).get('SOL');
    assert.equal(Number(position.qtyText), Math.abs(Number(qty)));
    assert.equal(position.qty, Number(qty));
  }
});

test('decimalsOf reads a decimal step', () => {
  assert.equal(decimalsOf('0.00001'), 5);
  assert.equal(decimalsOf('1'), 0);
  assert.equal(decimalsOf('0.1'), 1);
});

test('floorToStep never rounds up', () => {
  assert.equal(floorToStep(0.001239, '0.00001'), '0.00123');
  assert.equal(floorToStep(0.000009, '0.00001'), null);
  assert.equal(floorToStep(123.456, '0.1'), '123.4');
  assert.equal(floorToStep(0.29, '0.01'), '0.29');
});

test('signedRanks is ordinal, signed and deterministic on ties', () => {
  assert.deepEqual(signedRanks([3, 1, 2]), [1, -1, 0]);
  assert.deepEqual(signedRanks([1, 1, 1]), [0, 0, 0]);
  assert.deepEqual(signedRanks([1, 1, 2]), [-1, 0, 1]);
});

test('capAndNormalise hits gross and respects cap', () => {
  const out = capAndNormalise([10, 1, -1, -10], 0.8, 0.3);
  const gross = out.reduce((s, w) => s + Math.abs(w), 0);
  assert.ok(Math.abs(gross - 0.8) < 1e-9, `gross ${gross}`);
  assert.ok(out.every((w) => Math.abs(w) <= 0.3 + 1e-9));
});

function row(base, { mom, vol, funding, mark = 100 }) {
  return {
    base,
    symbol: `${base}-PERP.HYPERLIQUID`,
    mark,
    mom,
    vol,
    fundingMean: funding,
    fundingDaily: [funding, funding, funding, funding, funding],
    closes: Array.from({ length: 30 }, (_, i) => mark * (1 + 0.001 * i)),
  };
}

test('computeWeights is dollar-neutral and hits target gross', () => {
  const rows = [
    row('BTC', { mom: 0.05, vol: 0.02, funding: 0.0001 }),
    row('ETH', { mom: 0.02, vol: 0.025, funding: 0.0002 }),
    row('SOL', { mom: 0.08, vol: 0.04, funding: -0.0001 }),
    row('XRP', { mom: -0.03, vol: 0.03, funding: 0.0003 }),
    row('ZEC', { mom: -0.06, vol: 0.05, funding: 0.0004 }),
    row('NEAR', { mom: -0.01, vol: 0.06, funding: 0.0002 }),
    row('HYPE', { mom: 0.04, vol: 0.045, funding: 0.0 }),
  ];
  const { weights, diagnostics } = computeWeights(rows, { gross: 0.85, maxLeg: 0.3 });
  assert.equal(weights.size, 7);
  const gross = [...weights.values()].reduce((s, w) => s + Math.abs(w), 0);
  const net = [...weights.values()].reduce((s, w) => s + w, 0);
  assert.ok(Math.abs(gross - 0.85) < 1e-3, `gross ${gross}`);
  assert.ok(Math.abs(net) < 1e-3, `net ${net}`);
  assert.ok([...weights.values()].every((w) => Math.abs(w) <= 0.3 + 1e-9));
  assert.ok(weights.get('SOL') > 0, 'strong momentum should be long');
  assert.ok(weights.get('ZEC') < 0, 'weak momentum should be short');
  assert.ok(diagnostics.legs.length === 7);
});

test('computeWeights caps an extremely quiet name', () => {
  const rows = [
    row('BTC', { mom: 0.10, vol: 0.0001, funding: -0.0005 }),
    row('ETH', { mom: 0.03, vol: 0.02, funding: 0.0001 }),
    row('SOL', { mom: 0.01, vol: 0.03, funding: 0.0001 }),
    row('XRP', { mom: -0.02, vol: 0.03, funding: 0.0001 }),
    row('ZEC', { mom: -0.03, vol: 0.04, funding: 0.0001 }),
    row('NEAR', { mom: -0.04, vol: 0.05, funding: 0.0001 }),
  ];
  const { weights } = computeWeights(rows, { gross: 0.85, maxLeg: 0.3 });
  assert.ok(weights.get('BTC') <= 0.3 + 1e-9, `BTC ${weights.get('BTC')}`);
});

test('computeWeights refuses a one-sided signal', () => {
  const rows = [
    row('BTC', { mom: 0.01, vol: 0.02, funding: 0.0001 }),
    row('ETH', { mom: 0.01, vol: 0.02, funding: 0.0001 }),
    row('SOL', { mom: 0.01, vol: 0.02, funding: 0.0001 }),
    row('XRP', { mom: 0.01, vol: 0.02, funding: 0.0001 }),
  ];
  const { weights } = computeWeights(rows);
  assert.equal(weights.size, 0);
});

test('computeWeights needs four usable legs', () => {
  const rows = [
    row('BTC', { mom: 0.01, vol: 0.02, funding: 0.0001 }),
    row('ETH', { mom: 0.02, vol: 0.02, funding: 0.0001 }),
    row('SOL', { mom: 0.03, vol: 0.02, funding: 0.0001 }),
  ];
  const { weights } = computeWeights(rows);
  assert.equal(weights.size, 0);
});

test('statistics helpers', () => {
  assert.deepEqual(logReturns([100, 110, 121]).map((r) => Number(r.toFixed(6))), [0.09531, 0.09531]);
  assert.ok(stdev([1, 1, 1]) === 0);
  assert.ok(Math.abs(stdev([1, 2, 3]) - 1) < 1e-12);
});

test('fade flips the momentum ranking', () => {
  const rows = [
    row('BTC', { mom: 0.05, vol: 0.02, funding: 0.0001 }),
    row('ETH', { mom: 0.02, vol: 0.025, funding: 0.0002 }),
    row('SOL', { mom: 0.08, vol: 0.04, funding: -0.0001 }),
    row('XRP', { mom: -0.03, vol: 0.03, funding: 0.0003 }),
    row('ZEC', { mom: -0.06, vol: 0.05, funding: 0.0004 }),
    row('HYPE', { mom: 0.04, vol: 0.045, funding: 0.0 }),
  ];
  const params = { gross: 0.85, maxLeg: 0.3 };
  const mom = computeWeights(rows, params);
  const fade = computeWeights(rows, { ...params, fade: true });
  assert.ok(mom.weights.get('SOL') > 0, 'momentum longs the strongest');
  assert.ok(mom.weights.get('ZEC') < 0, 'momentum shorts the weakest');
  assert.ok(fade.weights.get('SOL') < 0, 'fade shorts the strongest');
  assert.ok(fade.weights.get('ZEC') > 0, 'fade longs the weakest');
  const gross = [...fade.weights.values()].reduce((s, w) => s + Math.abs(w), 0);
  assert.ok(Math.abs(gross - 0.85) < 1e-3, `gross ${gross}`);
});

test('default plan is conservative', () => {
  assert.ok(DEFAULT_PLAN.gross <= 2.5);
  assert.ok(DEFAULT_PLAN.maxLeg <= 0.5);
});

console.log(`\n${passed} tests passed`);
