// Cross-sectional, dollar-neutral perp plan.
//
// The score is MPPM(gamma=10) over daily splits, which punishes variance far more than
// it rewards raw return. So the plan is built to keep portfolio volatility small:
//
//   1. rank momentum (5 completed days) and funding carry across the universe;
//   2. blend the two ranks into one attractiveness score;
//   3. de-mean it so the book is dollar-neutral;
//   4. divide each leg by its 20-day realised volatility, then de-mean again;
//   5. normalise the sum of absolute weights to the target gross exposure;
//   6. waterfill a per-leg cap.
//
// Positive funding means longs pay shorts, so the carry rank enters with a negative
// sign: short the expensive side, long the cheap side.
//
// This module is pure. It makes no network calls and keeps no state, so the same
// function is used by the live loop, by PLAN_ONLY, and by the unit tests.

import { mean } from './util.mjs';
import { UNIVERSE } from './market.mjs';

export const DEFAULT_PLAN = Object.freeze({
  gross: 2.0,
  maxLeg: 0.40,
  momDays: 5,
  volDays: 20,
  fundDays: 5,
  momWeight: 0.70,
  fundWeight: 0.30,
  volFloor: 0.008,
  minLegs: 4,
  minLegWeight: 0.03,
  /** Mean reversion: rank the recent move with the opposite sign (long losers, short winners). */
  fade: false,
});

/** Signed ordinal ranks in [-1, 1]. The largest value gets +1. Ties break by index. */
export function signedRanks(values) {
  const n = values.length;
  const out = new Array(n).fill(0);
  if (n <= 1) return out;
  const spread = Math.max(...values) - Math.min(...values);
  if (!(spread > 1e-12)) return out; // no discrimination at all
  const order = values.map((value, index) => ({ value, index }));
  order.sort((a, b) => (a.value !== b.value ? a.value - b.value : a.index - b.index));
  for (let rank = 0; rank < n; rank++) {
    out[order[rank].index] = -1 + (2 * rank) / (n - 1);
  }
  return out;
}

/** Waterfill weights to `gross` while keeping every |weight| <= cap. */
export function capAndNormalise(vector, gross, cap) {
  const n = vector.length;
  const out = new Array(n).fill(0);
  let active = vector.map((v, i) => i).filter((i) => Math.abs(vector[i]) > 0);
  let remaining = gross;
  let guard = 0;

  while (active.length > 0 && guard++ <= n) {
    const sumAbs = active.reduce((sum, i) => sum + Math.abs(vector[i]), 0);
    if (!(sumAbs > 0)) break;
    const proposed = new Map(active.map((i) => [i, (vector[i] / sumAbs) * remaining]));
    const over = active.filter((i) => Math.abs(proposed.get(i)) > cap + 1e-12);

    if (over.length === 0) {
      for (const i of active) out[i] = proposed.get(i);
      return out;
    }
    for (const i of over) {
      out[i] = Math.sign(vector[i]) * cap;
      remaining -= cap;
    }
    active = active.filter((i) => !over.includes(i));
  }

  // More legs hit the cap than `gross` can fund: the last pass is all caps.
  return out;
}

/**
 * Build target weights from market inputs.
 *
 * @param {Array} rows output of market.loadMarketInputs().rows
 * @param {Partial<typeof DEFAULT_PLAN>} overrides plan parameters
 * @returns {{weights: Map<string, number>, diagnostics: object}}
 */
export function computeWeights(rows, overrides = {}) {
  const cfg = { ...DEFAULT_PLAN, ...overrides };
  const valid = rows.filter(
    (r) =>
      Number.isFinite(r.mom) &&
      Number.isFinite(r.vol) &&
      r.vol > 0 &&
      Number.isFinite(r.fundingMean) &&
      Number.isFinite(r.mark) &&
      r.mark > 0,
  );

  if (valid.length < cfg.minLegs) {
    return {
      weights: new Map(),
      diagnostics: {
        reason: `only ${valid.length} usable legs (need ${cfg.minLegs})`,
        usable: valid.map((r) => r.base),
        grossTarget: cfg.gross,
      },
    };
  }

  const momRanks = signedRanks(valid.map((r) => (cfg.fade ? -r.mom : r.mom)));
  const fundRanks = signedRanks(valid.map((r) => r.fundingMean));

  // Higher = more attractive to own: strong momentum, cheap funding.
  const attractiveness = valid.map(
    (r, i) => cfg.momWeight * momRanks[i] - cfg.fundWeight * fundRanks[i],
  );

  // Dollar-neutral directional signal.
  const centered = attractiveness.map((a) => a - mean(attractiveness));

  // Inverse-vol tilt, then de-mean again so the book stays dollar-neutral.
  const invVol = centered.map((a, i) => a / Math.max(valid[i].vol, cfg.volFloor));
  const invVolMean = mean(invVol);
  const tilted = invVol.map((v) => v - invVolMean);

  const sumAbs = tilted.reduce((sum, v) => sum + Math.abs(v), 0);
  if (!(sumAbs > 0)) {
    return {
      weights: new Map(),
      diagnostics: { reason: 'no cross-sectional signal after volatility tilt', usable: valid.map((r) => r.base) },
    };
  }

  const scaled = tilted.map((v) => (v / sumAbs) * cfg.gross);
  const capped = capAndNormalise(scaled, cfg.gross, cfg.maxLeg);

  // A leg worth less than `minLegWeight` of equity is not worth a round trip: zero it and
  // hand its budget back to the rest, staying inside the per-leg cap.
  const thinned = capped.map((w) => (Math.abs(w) >= cfg.minLegWeight ? w : 0));
  // Re-centre so dropping a leg does not leave a net dollar exposure behind, then
  // renormalise the survivors to the target gross.
  const thinnedMean = mean(thinned);
  const recentred = thinned.map((w) => {
    const v = w - thinnedMean;
    return Math.abs(v) >= cfg.minLegWeight / 2 ? v : 0;
  });
  const thinnedAbs = recentred.reduce((sum, w) => sum + Math.abs(w), 0);
  const final = thinnedAbs > 0 ? capAndNormalise(recentred, cfg.gross, cfg.maxLeg) : recentred;

  // Removing a dust leg leaves a few dollars of net exposure behind. Take it out across
  // the surviving legs so the book is dollar-neutral to the cent.
  const netResidual = final.reduce((sum, w) => sum + w, 0);
  const activeLegs = final.filter((w) => w !== 0).length;
  const shift = netResidual / Math.max(1, activeLegs);
  const shiftFits = final.every((w) => w === 0 || Math.abs(w - shift) <= cfg.maxLeg + 1e-12);
  if (
    activeLegs > 0 &&
    Math.abs(netResidual) > 1e-12 &&
    Math.abs(netResidual) <= cfg.minLegWeight &&
    shiftFits
  ) {
    for (let i = 0; i < final.length; i++) {
      if (final[i] !== 0) final[i] -= shift;
    }
  }

  const weights = new Map();
  const legs = [];
  valid.forEach((row, i) => {
    const weight = Number(final[i].toFixed(6));
    weights.set(row.base, weight);
    legs.push({
      base: row.base,
      symbol: row.symbol,
      weight,
      mark: row.mark,
      vol: Number(row.vol.toFixed(5)),
      mom: Number(row.mom.toFixed(5)),
      fundingDaily: Number(row.fundingMean.toFixed(7)),
      momRank: Number(momRanks[i].toFixed(3)),
      fundRank: Number(fundRanks[i].toFixed(3)),
      signal: cfg.fade ? 'fade' : 'momentum',
    });
  });

  // Diagnostics are written to the log and state so a reviewer can reconstruct why
  // the book looked the way it did.
  const gross = legs.reduce((sum, leg) => sum + Math.abs(leg.weight), 0);
  const net = legs.reduce((sum, leg) => sum + leg.weight, 0);
  const longGross = legs.filter((l) => l.weight > 0).reduce((s, l) => s + l.weight, 0);
  const shortGross = legs.filter((l) => l.weight < 0).reduce((s, l) => s - l.weight, 0);

  return {
    weights,
    diagnostics: {
      legs: legs.sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight)),
      gross: Number(gross.toFixed(6)),
      net: Number(net.toFixed(6)),
      longGross: Number(longGross.toFixed(6)),
      shortGross: Number(shortGross.toFixed(6)),
      grossTarget: cfg.gross,
      maxLeg: cfg.maxLeg,
      dropped: rows.filter((r) => !valid.includes(r)).map((r) => r.base),
    },
  };
}

/** Deterministic tie order used when two legs have the same weight and need sorting. */
export function universeOrder(base) {
  const index = UNIVERSE.indexOf(base);
  return index === -1 ? UNIVERSE.length : index;
}
