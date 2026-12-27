// Market inputs from Binance's public REST API.
//
// predicted.gg publishes no quotes, and Hyperliquid's API does not resolve from this
// machine. Binance USD-margined perpetuals are the closest public venue: the same coins,
// the same kind of 8-hour funding, and a deep, free feed that needs no key. The venue
// fills at Hyperliquid's touch, so a Binance mark is a signal and sizing reference, not
// an execution price.
//
// Everything here is read-only and keyless.

import { logReturns, mean, stdev, utcDayKey } from './util.mjs';

const FUTURES = 'https://fapi.binance.com';
const REQUEST_TIMEOUT_MS = 15_000;

/**
 * The perps this bot trades. predicted.gg also lists NEAR-PERP.HYPERLIQUID, but its book
 * is too thin for the target size: a 16%-of-equity leg would take hours to work at the
 * venue's one-minute volume cap. The six names below can be rebuilt inside a day.
 */
export const UNIVERSE = ['BTC', 'ETH', 'SOL', 'XRP', 'ZEC', 'HYPE'];

/** Base coin -> Binance USDT-margined perpetual symbol. */
export const BINANCE_SYMBOL = {
  BTC: 'BTCUSDT',
  ETH: 'ETHUSDT',
  SOL: 'SOLUSDT',
  XRP: 'XRPUSDT',
  ZEC: 'ZECUSDT',
  NEAR: 'NEARUSDT',
  HYPE: 'HYPEUSDT',
};

export function venueSymbol(base) {
  return `${base}-PERP.HYPERLIQUID`;
}

export class MarketDataError extends Error {}

async function getJson(url, { tries = 3 } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const body = await res.text();
      if (!res.ok) {
        throw new MarketDataError(`HTTP ${res.status} from ${new URL(url).host}: ${body.slice(0, 200)}`);
      }
      return JSON.parse(body);
    } catch (err) {
      lastError = err;
      if (attempt < tries) await new Promise((r) => setTimeout(r, 350 * attempt));
    }
  }
  throw lastError;
}

/** Marks and last funding for every symbol, in one call. */
export async function fetchPerpMarks() {
  const rows = await getJson(`${FUTURES}/fapi/v1/premiumIndex`);
  const out = new Map();
  if (!Array.isArray(rows)) return out;
  for (const row of rows) {
    const mark = Number(row.markPrice);
    const lastFunding = Number(row.lastFundingRate);
    if (Number.isFinite(mark) && mark > 0) {
      out.set(String(row.symbol), {
        mark,
        lastFunding: Number.isFinite(lastFunding) ? lastFunding : 0,
      });
    }
  }
  return out;
}

/** Completed daily closes, oldest first. The still-forming UTC day is dropped. */
export async function fetchDailyCloses(binanceSymbol, limit = 45) {
  const raw = await getJson(`${FUTURES}/fapi/v1/klines?symbol=${binanceSymbol}&interval=1d&limit=${limit}`);
  if (!Array.isArray(raw)) throw new MarketDataError(`unexpected klines payload for ${binanceSymbol}`);
  const now = Date.now();
  return raw
    .filter((k) => Array.isArray(k) && Number(k[6]) < now)
    .map((k) => Number(k[4]))
    .filter((c) => Number.isFinite(c) && c > 0);
}

/**
 * Daily funding totals (fraction of notional per day, positive means longs pay) for the
 * completed UTC days, oldest first. Binance settles every 8 hours; three settlements make
 * a day. The current partial day is dropped so a rebalance near midnight cannot see a
 * one-settlement day as a quiet one.
 */
export async function fetchDailyFunding(binanceSymbol, limit = 60) {
  const raw = await getJson(`${FUTURES}/fapi/v1/fundingRate?symbol=${binanceSymbol}&limit=${limit}`);
  if (!Array.isArray(raw)) throw new MarketDataError(`unexpected funding payload for ${binanceSymbol}`);
  const today = utcDayKey();
  const byDay = new Map();
  for (const row of raw) {
    const rate = Number(row.fundingRate);
    const time = Number(row.fundingTime);
    if (!Number.isFinite(rate) || !Number.isFinite(time)) continue;
    const day = utcDayKey(new Date(time));
    if (day >= today) continue;
    byDay.set(day, (byDay.get(day) ?? 0) + rate);
  }
  return [...byDay.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, sum]) => sum);
}

/** The trailing realised volatility of a close series, as a daily sample stdev. */
export function realisedVol(closes, lookback = 20) {
  const returns = logReturns(closes);
  if (returns.length < lookback) return null;
  return stdev(returns.slice(-lookback));
}

/** A trailing log momentum over `days` completed closes. */
export function momentum(closes, days = 5) {
  if (closes.length < days + 1) return null;
  const last = closes[closes.length - 1];
  const then = closes[closes.length - 1 - days];
  if (!(last > 0) || !(then > 0)) return null;
  return Math.log(last / then);
}

/**
 * Load every symbol's signal inputs. One failing symbol is skipped, not invented: the
 * plan simply has fewer legs, and too few legs means no trade.
 */
export async function loadMarketInputs({ universe = UNIVERSE, volDays = 20, momDays = 5, fundDays = 5 } = {}) {
  const marks = await fetchPerpMarks();
  const rows = [];
  const errors = [];
  await Promise.all(
    universe.map(async (base) => {
      const binance = BINANCE_SYMBOL[base];
      if (!binance) {
        errors.push({ base, error: 'no Binance mapping' });
        return;
      }
      try {
        const [closes, fundingDaily] = await Promise.all([
          fetchDailyCloses(binance),
          fetchDailyFunding(binance),
        ]);
        const markRow = marks.get(binance);
        const mark = markRow?.mark ?? null;
        const vol = realisedVol(closes, volDays);
        const mom = momentum(closes, momDays);
        rows.push({
          base,
          symbol: venueSymbol(base),
          binance,
          closes,
          fundingDaily,
          mark,
          lastFunding: markRow?.lastFunding ?? null,
          vol,
          mom,
          fundingMean: fundingDaily.length >= 3 ? mean(fundingDaily.slice(-fundDays)) : null,
        });
      } catch (err) {
        errors.push({ base, error: err.message });
      }
    }),
  );
  rows.sort((a, b) => universe.indexOf(a.base) - universe.indexOf(b.base));
  return { rows, errors, fetchedAt: new Date().toISOString() };
}
