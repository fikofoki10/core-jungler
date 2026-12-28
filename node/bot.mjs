// Live trading loop for predicted-perps-week-01 (Node 22+, standard library only).
//
// The submitted commit changes the tag prefix: orders already accepted under the old
// commit no longer count toward the 80% share at the deadline reading, so the plan is
// sliced to 8% of equity per opening order. That is still a full 25%-cap-sized book
// rebuilt in a few minutes, and it brings the tagged share back over 80% in the first
// few hours. Closing and reducing orders stay exempt and sent whole.
//
// ---------------------------------------------------------------------------
// The book is a small, dollar-neutral basket of Hyperliquid perpetuals listed by
// predicted.gg. It is rebuilt once per UTC day from 5-day momentum and funding carry,
// inverse-volatility scaled, and held between rebalances. Orders are market orders so a
// partial fill at the venue's volume cap is still a usable fill; the next minute picks
// up whatever is left.
//
// Safety rails, in order of priority:
//   - never trade spot and never touch a symbol outside the perp whitelist;
//   - never exceed the gross exposure cap (2.6x, well under the venue's 5x) or the 25%
//     per-order equity cap;
//   - flatten on a 15% drawdown from the equity peak and stay flat for a day;
//   - flatten on a 3.5% loss inside one UTC day;
//   - flatten before the race deadline and stop.
//
// Every order carries client_order_id `mf1.<commit8>.<n>`, with n persisted before the
// order is sent. See README.md for the scoring rationale.

import { resolve } from 'node:path';
import { loadMarketInputs, fetchPerpMarks, UNIVERSE, BINANCE_SYMBOL, venueSymbol } from './lib/market.mjs';
import { computeWeights, DEFAULT_PLAN, universeOrder } from './lib/strategy.mjs';
import { Venue, VenueError } from './lib/venue.mjs';
import { loadState, saveState, nextClientOrderId } from './lib/state.mjs';
import { floorToStep, utcDayKey, sleep, fmtPct, round2 } from './lib/util.mjs';

const COMMIT8_RE = /^[0-9a-f]{8}$/;
const RACE_END = Date.parse(process.env.RACE_END?.trim() || '2027-01-02T23:30:00Z');
const TERMINAL = new Set(['filled', 'cancelled', 'rejected', 'expired']);
const PERP_SUFFIX = '-PERP.HYPERLIQUID';

function envNumber(name, fallback, { min = -Infinity, max = Infinity } = {}) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`${name} must be a number`);
  return Math.min(max, Math.max(min, value));
}

function readConfig() {
  const planOnly = process.env.PLAN_ONLY === '1';
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const commit8Raw = (process.env.RACE_COMMIT8 || '').trim().toLowerCase();
  const apiKey = (process.env.CT_API_KEY || '').trim();

  if (!planOnly) {
    if (!apiKey) throw new Error('CT_API_KEY is required to trade');
    if (!COMMIT8_RE.test(commit8Raw)) {
      throw new Error('RACE_COMMIT8 must be exactly 8 lowercase hex characters of the submitted commit');
    }
  }

  return {
    planOnly,
    baseUrl,
    apiKey,
    commit8: commit8Raw,
    statePath: resolve(process.env.STATE_PATH?.trim() || '.bot-state.json'),
    dryRun: process.env.DRY_RUN === '1',
    gross: envNumber('GROSS', DEFAULT_PLAN.gross, { min: 0.2, max: 2.6 }),
    intervalSec: envNumber('INTERVAL_SEC', 60, { min: 20, max: 300 }),
    once: process.env.ONCE === '1',
    plan: {
      ...DEFAULT_PLAN,
      gross: envNumber('GROSS', DEFAULT_PLAN.gross, { min: 0.2, max: 2.6 }),
      fade: (process.env.SIGNAL ?? '').trim().toLowerCase() === 'fade',
      momDays: (process.env.SIGNAL ?? '').trim().toLowerCase() === 'fade' ? 1 : DEFAULT_PLAN.momDays,
    },
    toleranceFrac: envNumber('TOLERANCE_FRAC', 0.012, { min: 0.002, max: 0.05 }),
    planTurnoverMin: envNumber('PLAN_TURNOVER_MIN', 0.25, { min: 0.0, max: 1.0 }),
    maxOrderFrac: envNumber('MAX_ORDER_FRAC', 0.08, { min: 0.05, max: 0.24 }),
    minOrderUsd: envNumber('MIN_ORDER_USD', 25, { min: 1, max: 1000 }),
    ddStop: envNumber('DD_STOP', 0.15, { min: 0.03, max: 0.5 }),
    dayStop: envNumber('DAY_STOP', 0.035, { min: 0.005, max: 0.2 }),
    profitLock: envNumber('PROFIT_LOCK', 0.03, { min: 0, max: 0.5 }),
    maxGross: envNumber('MAX_GROSS', 2.6, { min: 0.3, max: 3.0 }),
    raceEnd: RACE_END,
  };
}

function log(event, fields = {}) {
  console.log(JSON.stringify({ at: new Date().toISOString(), event, ...fields }));
}

function baseOf(symbol) {
  return symbol.endsWith(PERP_SUFFIX) ? symbol.slice(0, -PERP_SUFFIX.length) : null;
}

function tomorrowUtcDay(now = new Date()) {
  const d = new Date(now);
  d.setUTCDate(d.getUTCDate() + 1);
  return utcDayKey(d);
}

function buildInstrumentMap(instruments) {
  const map = new Map();
  for (const instrument of instruments) {
    const base = baseOf(instrument.symbol);
    if (!base) continue;
    map.set(base, {
      symbol: instrument.symbol,
      qtyIncrement: String(instrument.qty_increment),
      minQty: Number(instrument.min_qty),
      tradable: instrument.tradable === true && instrument.status === 'active',
    });
  }
  return map;
}

function positionMap(positionsResponse) {
  const map = new Map();
  for (const position of positionsResponse?.items ?? []) {
    const base = baseOf(String(position.symbol));
    if (!base) continue;
    const qty = Number(position.qty ?? 0);
    map.set(base, {
      symbol: String(position.symbol),
      qty,
      qtyText: String(Math.abs(qty)),
      mark: Number.isFinite(Number(position.mark_price)) ? Number(position.mark_price) : null,
    });
  }
  return map;
}

function exposure(positions, marks) {
  let gross = 0;
  let net = 0;
  for (const [base, position] of positions) {
    const binance = BINANCE_SYMBOL[base];
    const mark = position.mark ?? (binance ? marks.get(binance)?.mark : null) ?? null;
    if (!mark) continue;
    const notional = position.qty * mark;
    gross += Math.abs(notional);
    net += notional;
  }
  return { gross, net };
}

/** The book's current signed weights, as notional over equity. */
function heldWeights(positions, marks, equity) {
  const out = new Map();
  for (const [base, position] of positions) {
    const binance = BINANCE_SYMBOL[base];
    const mark = position.mark ?? (binance ? marks.get(binance)?.mark : null) ?? null;
    if (!mark) continue;
    out.set(base, (position.qty * mark) / equity);
  }
  return out;
}

/**
 * How much of the book a new plan would have to trade, as the sum of absolute weight
 * changes. A market round trip costs about 9 basis points, so a plan that would only
 * shuffle a couple of percent of equity is not worth executing: the old plan is kept and
 * the fees stay in the score.
 */
function planTurnover(held, target) {
  const bases = new Set([...held.keys(), ...target.keys()]);
  let total = 0;
  for (const base of bases) total += Math.abs((target.get(base) ?? 0) - (held.get(base) ?? 0));
  return total;
}

/** Place one order, tagging it and saving the tag before the request leaves. */
async function sendOrder({ venue, state, statePath, symbol, side, qty, effect, note }) {
  if (venue.dryRun) {
    log('order_dry', { symbol, side, qty, effect: effect ?? null, note });
    return { order: { status: 'filled', filled_qty: qty }, clientOrderId: 'dry' };
  }
  const clientOrderId = nextClientOrderId(state, state.commit8);
  saveState(statePath, state);

  const body = {
    client_order_id: clientOrderId,
    symbol,
    asset_class: 'crypto',
    side,
    type: 'market',
    qty,
    time_in_force: 'gtc',
  };
  if (effect) body.position_effect = effect;

  let response;
  try {
    response = await venue.placeOrder(body);
  } catch (err) {
    // A 503 recorded nothing; a transport failure may have recorded it. Either way the
    // same client_order_id makes the resend idempotent.
    const retryable = err instanceof VenueError ? err.status === 503 : err.transport === true;
    if (!retryable) throw err;
    log('order_retry', { id: clientOrderId, symbol, side, qty, reason: err.message });
    response = await venue.placeOrder(body);
  }

  const order = response?.order ?? {};
  log('order', {
    id: clientOrderId,
    symbol,
    side,
    qty,
    effect: effect ?? null,
    status: order.status ?? null,
    filled: order.filled_qty ?? null,
    avgPrice: order.avg_fill_price ?? null,
    venueReason: order.reason ?? null,
    note,
  });
  return { order, clientOrderId };
}

function sliceQty(qtyText, step, maxQty, minQty) {
  const total = Number(qtyText);
  if (!(total > 0)) return [];
  if (!(maxQty > 0) || total <= maxQty) return [qtyText];
  const slices = [];
  let left = total;
  let guard = 0;
  while (left > 1e-12 && guard++ < 20) {
    const take = Math.min(left, maxQty);
    const text = floorToStep(take, step);
    if (text === null || Number(text) < minQty) break;
    slices.push(text);
    left -= Number(text);
  }
  return slices;
}

/**
 * Bring one symbol toward its target. Returns the number of orders sent.
 * Sign flips are closed first, then opened, so a position_effect is never ambiguous.
 */
async function reconcileSymbol({ venue, state, statePath, base, position, price, targetNotional, equity, cfg, instrument, forceFlat }) {
  if (!instrument || !instrument.tradable) return 0;
  if (!(price > 0)) return 0;

  const currentQty = position?.qty ?? 0;
  const currentNotional = currentQty * price;
  const targetQty = forceFlat ? 0 : targetNotional / price;
  const deltaNotional = targetNotional - currentNotional;
  const tolerance = Math.max(equity * cfg.toleranceFrac, cfg.minOrderUsd);
  const symbol = instrument.symbol;
  const step = instrument.qtyIncrement;
  const minQty = instrument.minQty;
  const maxOrderNotional = equity * cfg.maxOrderFrac;

  const nearlyFlat = Math.abs(currentQty * price) < Math.max(1, cfg.minOrderUsd / 4);
  const targetFlat = forceFlat || (Math.abs(targetNotional) < tolerance / 2);

  // Full close: send exactly what is held. The venue closes dust below min_qty too.
  if (targetFlat && !nearlyFlat) {
    await sendOrder({
      venue, state, statePath, symbol,
      side: currentQty > 0 ? 'sell' : 'buy',
      qty: position.qtyText,
      effect: 'close',
      note: forceFlat ? 'flatten' : 'target_flat',
    });
    return 1;
  }
  if (targetFlat) return 0;

  if (Math.abs(deltaNotional) < tolerance) return 0;

  const flipsSign =
    (currentQty > 0 && targetQty < 0) || (currentQty < 0 && targetQty > 0);

  if (flipsSign) {
    const closeQty = position.qtyText;
    const { order: acceptedClose, clientOrderId: closeId } = await sendOrder({
      venue, state, statePath, symbol,
      side: currentQty > 0 ? 'sell' : 'buy',
      qty: closeQty,
      effect: 'close',
      note: 'flip_close',
    });
    // A market order fills after the venue's delay; wait for the final state before
    // opening the other side, so the book never carries both legs at once by accident.
    const finalClose = TERMINAL.has(acceptedClose?.status)
      ? acceptedClose
      : await venue.waitForFinal(closeId);
    const closeOrder = finalClose ?? acceptedClose;
    const filled = Number(closeOrder?.filled_qty ?? 0);
    // A market order at the touch should be final in well under the wait; if the close
    // did not finish, leave the open for the next cycle rather than doubling exposure.
    if (!(filled >= Math.abs(currentQty) - Number(step) * 0.5)) {
      log('flip_deferred', { symbol, wanted: closeQty, filled: closeOrder?.filled_qty ?? null });
      return 1;
    }
    const openQty = floorToStep(Math.abs(targetQty), step);
    if (openQty === null || Number(openQty) < minQty) return 1;
    const slices = sliceQty(openQty, step, maxOrderNotional / price, minQty);
    let sent = 1;
    for (const slice of slices) {
      await sendOrder({
        venue, state, statePath, symbol,
        side: targetQty > 0 ? 'buy' : 'sell',
        qty: slice,
        effect: 'open',
        note: 'flip_open',
      });
      sent++;
      if (slices.length > 1) await sleep(1_500);
    }
    return sent;
  }

  const side = deltaNotional > 0 ? 'buy' : 'sell';
  const reducing = (currentQty > 0 && side === 'sell') || (currentQty < 0 && side === 'buy');
  const effect = reducing ? 'close' : 'open';
  let qtyText = floorToStep(Math.abs(targetQty - currentQty), step);
  if (qtyText === null || Number(qtyText) < minQty) return 0;
  if (Number(qtyText) * price < cfg.minOrderUsd) return 0;

  if (reducing) {
    // A reduce is exempt from the volume cap and from the 25% per-order cap.
    await sendOrder({ venue, state, statePath, symbol, side, qty: qtyText, effect, note: 'rebalance' });
    return 1;
  }

  const maxQty = floorToStep(maxOrderNotional / price, step);
  const slices = sliceQty(qtyText, step, maxQty === null ? Infinity : Number(maxQty), minQty);
  let sent = 0;
  for (const slice of slices) {
    await sendOrder({ venue, state, statePath, symbol, side, qty: slice, effect, note: 'rebalance' });
    sent++;
    if (slices.length > 1) await sleep(1_500);
  }
  return sent;
}

async function loadInstruments(venue) {
  const instruments = await venue.getPerpInstruments();
  const map = buildInstrumentMap(instruments);
  const missing = UNIVERSE.filter((base) => !map.has(base));
  log('instruments', {
    count: map.size,
    bases: [...map.keys()].sort(),
    missing,
  });
  return map;
}

async function runPlan(cfg) {
  const { rows, errors, fetchedAt } = await loadMarketInputs({
    universe: UNIVERSE,
    volDays: cfg.plan.volDays,
    momDays: cfg.plan.momDays,
    fundDays: cfg.plan.fundDays,
  });
  const { weights, diagnostics } = computeWeights(rows, cfg.plan);
  const legs = [...weights.entries()]
    .map(([base, weight]) => ({ base, symbol: venueSymbol(base), weight }))
    .sort((a, b) => universeOrder(a.base) - universeOrder(b.base));
  log('plan', { fetchedAt, errors, weights: legs, diagnostics });
  return { rows, weights, diagnostics };
}

async function tick(ctx) {
  const { venue, state, statePath, cfg, instruments, lastMarks } = ctx;
  const now = new Date();
  const day = utcDayKey(now);

  const [account, positionsResponse] = await Promise.all([venue.getAccount(), venue.getPositions()]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error(`account equity is unusable: ${account.equity}`);

  const positions = positionMap(positionsResponse);

  // Marks: one public call per cycle. If it fails, fall back to the venue's position
  // marks and the last public marks kept in memory (never older than 15 minutes).
  let marks = new Map();
  try {
    marks = await fetchPerpMarks();
    const saved = {};
    for (const [binance, row] of marks) saved[binance] = row;
    state.lastMarks = { at: now.toISOString(), marks: saved };
    saveState(statePath, state);
  } catch (err) {
    log('marks_failed', { error: err.message });
    const age = state.lastMarks ? Date.now() - Date.parse(state.lastMarks.at) : Infinity;
    if (state.lastMarks && age < 15 * 60_000) {
      for (const [binance, row] of Object.entries(state.lastMarks.marks)) marks.set(binance, row);
    }
  }

  // Risk bookkeeping.
  if (state.peakEquity === null || equity > state.peakEquity) state.peakEquity = equity;
  if (state.dayKey !== day || state.dayOpenEquity === null) {
    state.dayKey = day;
    state.dayOpenEquity = equity;
  }
  if (state.pauseUntilDay && state.pauseUntilDay <= day) state.pauseUntilDay = null;

  const drawdown = state.peakEquity > 0 ? 1 - equity / state.peakEquity : 1;
  const dayPnl = state.dayOpenEquity > 0 ? equity / state.dayOpenEquity - 1 : 0;
  const pastRaceEnd = now.getTime() >= cfg.raceEnd;

  let forceFlat = false;
  let haltReason = null;
  if (pastRaceEnd) {
    forceFlat = true;
    haltReason = 'race_end';
  } else if (state.halted) {
    forceFlat = true;
    haltReason = 'halted';
  } else if (state.pauseUntilDay && state.pauseUntilDay > day) {
    forceFlat = true;
    haltReason = `drawdown_pause_until_${state.pauseUntilDay}`;
  } else if (drawdown > cfg.ddStop) {
    forceFlat = true;
    haltReason = 'drawdown';
    if (drawdown > 0.30) state.halted = true;
    else state.pauseUntilDay = tomorrowUtcDay(now);
    log('risk_flat', { drawdown, equity, peakEquity: state.peakEquity, pauseUntilDay: state.pauseUntilDay ?? null });
  } else if (cfg.profitLock > 0 && dayPnl >= cfg.profitLock) {
    // Bank the day: flatten and stay flat until the next UTC day, so a later reversal
    // cannot give the locked gain back.
    forceFlat = true;
    haltReason = 'profit_lock';
    state.pauseUntilDay = tomorrowUtcDay(now);
    saveState(statePath, state);
    log('profit_lock', { dayPnl, profitLock: cfg.profitLock, equity, pauseUntilDay: state.pauseUntilDay });
  } else if (dayPnl < -cfg.dayStop) {
    // A hard daily stop: flatten and stay flat until the next UTC day. Without the pause
    // the next cycle would rebuild the same book and keep losing.
    forceFlat = true;
    haltReason = 'day_loss';
    state.pauseUntilDay = tomorrowUtcDay(now);
    saveState(statePath, state);
    log('risk_flat', { dayPnl, equity, dayOpenEquity: state.dayOpenEquity, pauseUntilDay: state.pauseUntilDay });
  }

  // One plan per UTC day, built shortly after midnight so the first funding settlement
  // of the day is already known. Do not start a fresh plan late in the evening.
  const held = heldWeights(positions, marks, equity);
  const minutesOfDay = now.getUTCHours() * 60 + now.getUTCMinutes();
  if (!forceFlat && !state.halted && state.planDay !== day && minutesOfDay >= 5 && now.getUTCHours() < 22) {
    try {
      const { weights, diagnostics } = await runPlan(ctx.cfg);
      if (weights.size > 0) {
        const turnover = planTurnover(held, weights);
        if (state.plan && turnover < cfg.planTurnoverMin) {
          // The old book is close enough. Keep it, and do not rebuild it for a few
          // basis points of weight drift.
          state.planDay = day;
          saveState(statePath, state);
          log('plan_held', {
            day,
            turnover: Number(turnover.toFixed(4)),
            threshold: cfg.planTurnoverMin,
            keptPlanDay: state.plan.day,
            weights: [...weights.entries()],
          });
        } else {
          state.plan = {
            day,
            createdAt: now.toISOString(),
            weights: Object.fromEntries(weights),
            diagnostics,
          };
          state.planDay = day;
          state.lastRebalanceAt = now.toISOString();
          saveState(statePath, state);
          log('plan_saved', {
            day,
            turnover: Number(turnover.toFixed(4)),
            weights: [...weights.entries()],
            gross: diagnostics.gross,
            net: diagnostics.net,
          });
        }
      } else {
        log('plan_empty', { day, diagnostics });
      }
    } catch (err) {
      log('plan_failed', { day, error: err.message });
    }
  }

  const planWeights = state.plan?.weights ?? {};
  const planAgeDays = state.plan?.day
    ? Math.round((Date.parse(`${day}T00:00:00Z`) - Date.parse(`${state.plan.day}T00:00:00Z`)) / 86_400_000)
    : null;

  // Gross exposure guard: if actual gross is already above the hard cap, the next
  // target is scaled down before any new opening order is sent.
  const { gross: grossNotional, net: netNotional } = exposure(positions, marks);
  const grossRatio = grossNotional / equity;
  if (grossRatio > cfg.maxGross && !forceFlat) {
    log('gross_guard', { grossRatio, maxGross: cfg.maxGross });
    forceFlat = true;
    haltReason = 'gross_cap';
  }

  const bases = new Set([
    ...UNIVERSE,
    ...Object.keys(planWeights),
    ...positions.keys(),
  ]);

  let ordersSent = 0;
  const actions = [];
  for (const base of [...bases].sort((a, b) => universeOrder(a) - universeOrder(b))) {
    const symbol = venueSymbol(base);
    const instrument = instruments.get(base);
    if (!instrument) {
      if (positions.has(base)) log('unknown_position', { base, symbol });
      continue;
    }
    const position = positions.get(base) ?? null;
    const binance = BINANCE_SYMBOL[base];
    const price = position?.mark ?? (binance ? marks.get(binance)?.mark : null) ?? null;
    if (!price) {
      if (position && Math.abs(position.qty) > 0) log('no_mark', { base });
      continue;
    }

    const targetWeight = forceFlat ? 0 : Number(planWeights[base] ?? 0);
    const targetNotional = targetWeight * equity;
    try {
      const sent = await reconcileSymbol({
        venue, state, statePath, base, position, price, targetNotional,
        equity, cfg, instrument, forceFlat,
      });
      if (sent > 0) {
        ordersSent += sent;
        actions.push({ base, targetWeight: Number(targetWeight.toFixed(4)), sent });
      }
    } catch (err) {
      log('order_error', { base, symbol, error: err.message, status: err.status ?? null, details: err.details ?? null });
    }
  }

  saveState(statePath, state);

  log('cycle', {
    day,
    equity: round2(equity),
    grossRatio: Number(grossRatio.toFixed(4)),
    netNotional: round2(netNotional),
    drawdown: Number(drawdown.toFixed(5)),
    dayPnl: Number(dayPnl.toFixed(5)),
    peakEquity: round2(state.peakEquity),
    planDay: state.plan?.day ?? null,
    planAgeDays,
    targetGross: state.plan ? Object.values(planWeights).reduce((s, w) => s + Math.abs(w), 0).toFixed(4) : '0',
    forceFlat,
    haltReason,
    ordersSent,
    actions,
    positions: [...positions.entries()].map(([base, p]) => ({ base, qty: p.qty, mark: p.mark })),
  });

  return { forceFlat, ordersSent, positions };
}

async function main() {
  const cfg = readConfig();

  if (cfg.planOnly) {
    const { rows, errors } = await loadMarketInputs({
      universe: UNIVERSE,
      volDays: cfg.plan.volDays,
      momDays: cfg.plan.momDays,
      fundDays: cfg.plan.fundDays,
    });
    const { weights, diagnostics } = computeWeights(rows, cfg.plan);
    const output = {
      generatedAt: new Date().toISOString(),
      parameters: cfg.plan,
      rows: rows.map((r) => ({
        base: r.base,
        mark: r.mark,
        vol: r.vol,
        mom: r.mom,
        fundingMean: r.fundingMean,
      })),
      errors,
      weights: Object.fromEntries(weights),
      diagnostics,
    };
    console.log(JSON.stringify(output, null, 2));
    return;
  }

  const state = loadState(cfg.statePath, cfg.commit8);
  saveState(cfg.statePath, state);
  const venue = new Venue({ baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, dryRun: cfg.dryRun });

  let instruments = await loadInstruments(venue);
  log('start', {
    baseUrl: cfg.baseUrl,
    commit8: cfg.commit8,
    gross: cfg.gross,
    statePath: cfg.statePath,
    seq: state.seq,
    raceEnd: new Date(cfg.raceEnd).toISOString(),
    symbols: UNIVERSE,
  });

  const ctx = { venue, state, statePath: cfg.statePath, cfg, instruments, lastMarks: null };
  let flatAfterEnd = 0;

  while (true) {
    try {
      const result = await tick(ctx);
      if (result.forceFlat) {
        const stillOpen = [...result.positions.values()].some((p) => Math.abs(p.qty) > 0);
        if (!stillOpen) {
          flatAfterEnd++;
          if (Date.now() >= cfg.raceEnd) {
            log('done', { reason: 'race_end_flat' });
            break;
          }
        }
      }
      // Instruments change rarely; refresh once an hour.
      if (Math.random() < 0.02) {
        try {
          instruments = await loadInstruments(venue);
          ctx.instruments = instruments;
        } catch (err) {
          log('instruments_refresh_failed', { error: err.message });
        }
      }
    } catch (err) {
      log('cycle_error', { error: err.message, status: err.status ?? null, details: err.details ?? null });
    }

    if (cfg.once) break;
    await sleep(cfg.intervalSec * 1000);
  }
}

main().catch((err) => {
  console.error(JSON.stringify({ at: new Date().toISOString(), event: 'fatal', error: err.message }));
  process.exit(1);
});
