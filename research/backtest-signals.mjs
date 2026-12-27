// Offline comparison of candidate signals on the same daily closes and the same sizing.
// Nothing here touches the live bot: it only reads Binance daily klines and prints a table.
//
//   node research/backtest-signals.mjs
//
// Signals compared:
//   mom5     the live plan (5 completed days of momentum + funding carry)
//   fade1    fade yesterday's move (mean reversion, one day)
//   fade2    fade the two-day move
//   fade1x   fade only the single most overextended name, long the one most oversold

import { computeWeights } from '../node/lib/strategy.mjs';
import { stdev, logReturns } from '../node/lib/util.mjs';

const SYMBOLS = {
  BTC: 'BTCUSDT',
  ETH: 'ETHUSDT',
  SOL: 'SOLUSDT',
  XRP: 'XRPUSDT',
  ZEC: 'ZECUSDT',
  HYPE: 'HYPEUSDT',
  NEAR: 'NEARUSDT',
};

const FUTURES = 'https://fapi.binance.com';

async function dailyCloses(symbol, limit = 120) {
  const url = `${FUTURES}/fapi/v1/klines?symbol=${symbol}&interval=1d&limit=${limit}`;
  const res = await fetch(url, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${symbol}`);
  const rows = await res.json();
  const now = Date.now();
  const out = [];
  for (const row of rows) {
    const closeTime = Number(row[6]);
    if (!(closeTime < now)) continue; // drop the forming day
    out.push(Number(row[4]));
  }
  return out;
}

function rowFor(base, closes, t, signal) {
  const win = signal.window;
  const from = t - win;
  const mom = Math.log(closes[t] / closes[from]);
  const rets = logReturns(closes.slice(Math.max(0, t - 20), t + 1));
  return {
    base,
    symbol: `${base}-PERP.HYPERLIQUID`,
    mark: closes[t],
    mom,
    vol: stdev(rets),
    fundingMean: 0,
    fundingDaily: [0, 0, 0, 0, 0],
    closes: closes.slice(0, t + 1),
  };
}

function stats(daily, label) {
  const n = daily.length;
  const avg = daily.reduce((s, r) => s + r, 0) / n;
  const sd = stdev(daily);
  const cum = daily.reduce((s, r) => s * (1 + r), 1) - 1;
  let peak = 1;
  let eq = 1;
  let dd = 0;
  for (const r of daily) {
    eq *= 1 + r;
    peak = Math.max(peak, eq);
    dd = Math.max(dd, 1 - eq / peak);
  }
  const sharpe = sd > 0 ? (avg / sd) * Math.sqrt(365) : 0;
  return { label, n, cum, avg, sd, dd, sharpe };
}

const signals = [
  { label: 'mom5 (live)', kind: 'mom', window: 5 },
  { label: 'fade1', kind: 'fade', window: 1 },
  { label: 'fade2', kind: 'fade', window: 2 },
];

const data = {};
for (const [base, sym] of Object.entries(SYMBOLS)) {
  data[base] = await dailyCloses(sym, 120);
}

const minLen = Math.min(...Object.values(data).map((c) => c.length));
const start = Math.max(22, minLen - 25); // 25 test days, enough 20-day vol history
const days = [];
for (let t = start; t < minLen - 1; t++) days.push(t);

console.log(`universe=${Object.keys(SYMBOLS).length} days=${days.length} gross=2.0 cap=0.4`);
console.log('signal          cum%    netCum%    avg%     vol%     maxDD%   sharpe~  turnover');

const results = [];
for (const sig of signals) {
  const daily = [];
  const netDaily = [];
  let prev = new Map();
  let turnoverSum = 0;
  for (const t of days) {
    const rows = Object.entries(data).map(([base, closes]) => rowFor(base, closes, t, sig));
    const { weights } = computeWeights(rows, { gross: 2.0, maxLeg: 0.4, fade: sig.kind === 'fade' });
    let r = 0;
    for (const [base, w] of weights.entries()) {
      const c = data[base];
      r += w * (c[t + 1] / c[t] - 1);
    }
    let turn = 0;
    for (const base of Object.keys(SYMBOLS)) {
      turn += Math.abs((weights.get(base) || 0) - (prev.get(base) || 0));
    }
    turnoverSum += turn;
    prev = weights;
    daily.push(r);
    netDaily.push(r - turn * 0.00045); // 4.5 bps taker per unit of turnover
  }
  const s = stats(daily, sig.label);
  s.net = stats(netDaily, sig.label);
  s.turnover = turnoverSum / days.length;
  results.push(s);
  console.log(
    `${s.label.padEnd(15)} ${(s.cum * 100).toFixed(2).padStart(7)} ${(s.net.cum * 100).toFixed(2).padStart(8)} ${(s.avg * 100).toFixed(3).padStart(8)} ${(s.sd * 100).toFixed(3).padStart(8)} ${(s.dd * 100).toFixed(2).padStart(8)} ${s.sharpe.toFixed(2).padStart(8)} ${s.turnover.toFixed(2).padStart(9)}`,
  );
}

// What the last 8 days looked like, day by day.
console.log('\nlast 8 days, daily return %');
console.log('day   ' + signals.map((s) => s.label.padEnd(13)).join(''));
for (const t of days.slice(-8)) {
  const cells = [];
  for (const sig of signals) {
    const rows = Object.entries(data).map(([base, closes]) => rowFor(base, closes, t, sig));
    const { weights } = computeWeights(rows, { gross: 2.0, maxLeg: 0.4, fade: sig.kind === 'fade' });
    let r = 0;
    for (const [base, w] of weights.entries()) r += w * (data[base][t + 1] / data[base][t] - 1);
    cells.push((r * 100).toFixed(2).padStart(6) + '       ');
  }
  console.log(String(t).padEnd(5) + cells.join(''));
}


// Rails: a hard daily stop and a daily profit lock both end the day flat, so the day
// return is clipped instead of compounding. Approximate at daily granularity.
const railDaily = [];
for (const t of days) {
  const rows = Object.entries(data).map(([base, closes]) => rowFor(base, closes, t, { kind: "fade", window: 1 }));
  const { weights } = computeWeights(rows, { gross: 2.0, maxLeg: 0.4, fade: true });
  let r = 0;
  for (const [base, w] of weights.entries()) r += w * (data[base][t + 1] / data[base][t] - 1);
  railDaily.push(Math.max(-0.02, Math.min(0.03, r)));
}
const rail = stats(railDaily, "fade1+rails");
console.log(
  `${rail.label.padEnd(15)} ${(rail.cum * 100).toFixed(2).padStart(7)} ${(rail.cum * 100).toFixed(2).padStart(8)} ${(rail.avg * 100).toFixed(3).padStart(8)} ${(rail.sd * 100).toFixed(3).padStart(8)} ${(rail.dd * 100).toFixed(2).padStart(8)} ${rail.sharpe.toFixed(2).padStart(8)}       n/a`,
);
