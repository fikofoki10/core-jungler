// Small numeric and formatting helpers. No dependencies, no side effects.

/** UTC calendar day key, e.g. "2026-12-27". */
export function utcDayKey(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

/** Number of decimal places in a decimal string such as "0.00001". */
export function decimalsOf(stepText) {
  const text = String(stepText).trim();
  const dot = text.indexOf('.');
  return dot === -1 ? 0 : text.length - dot - 1;
}

/**
 * Floor a positive number down onto a decimal step and return it as the fixed-point
 * string the venue expects. Never rounds up, because an off-grid quantity is refused.
 */
export function floorToStep(value, stepText) {
  const step = Number(stepText);
  const decimals = decimalsOf(stepText);
  if (!Number.isFinite(value) || value <= 0 || !Number.isFinite(step) || step <= 0) return null;
  const units = Math.floor(value / step + 1e-9);
  if (units <= 0) return null;
  return (units * step).toFixed(decimals);
}

/** Numeric value of a floored step quantity, or 0 when the quantity is dust. */
export function stepValue(value, stepText) {
  const text = floorToStep(value, stepText);
  return text === null ? 0 : Number(text);
}

export function mean(xs) {
  return xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;
}

export function stdev(xs) {
  if (xs.length < 2) return 0;
  const mu = mean(xs);
  const variance = xs.reduce((a, b) => a + (b - mu) ** 2, 0) / (xs.length - 1);
  return Math.sqrt(variance);
}

export function logReturns(closes) {
  const out = [];
  for (let i = 1; i < closes.length; i++) {
    if (closes[i] > 0 && closes[i - 1] > 0) out.push(Math.log(closes[i] / closes[i - 1]));
  }
  return out;
}

export function clamp(x, lo, hi) {
  return Math.min(hi, Math.max(lo, x));
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

export function round2(x) {
  return Math.round(x * 100) / 100;
}

export function fmtPct(x, digits = 3) {
  if (!Number.isFinite(x)) return 'n/a';
  return `${(x * 100).toFixed(digits)}%`;
}

/** One-line JSON with stable key order, used for diagnostics in the state file. */
export function stableObject(entries) {
  const out = {};
  for (const [key, value] of entries) out[key] = value;
  return out;
}
