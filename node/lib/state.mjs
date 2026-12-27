// Durable bot state.
//
// The only irreplaceable value is the order counter: client_order_id tags must be
// monotonic and never reused. It is saved with write-then-rename *before* an order is
// sent, so a crash may skip a number but can never replay one.
//
// A state file that exists but does not parse is a hard error. Starting again from 1
// would reuse tags, which is worse than stopping.

import { existsSync, readFileSync, renameSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const VERSION = 1;

export function freshState(commit8) {
  return {
    version: VERSION,
    commit8,
    // Start the counter at the Unix second, not at zero. If this file is ever lost the
    // next run begins far above anything already sent, so a tag is never reused; the tag
    // format only requires a monotonically increasing integer, not a particular start.
    seq: Math.floor(Date.now() / 1000),
    createdAt: new Date().toISOString(),
    peakEquity: null,
    dayKey: null,
    dayOpenEquity: null,
    planDay: null,
    plan: null,
    pauseUntilDay: null,
    halted: false,
    lastRebalanceAt: null,
  };
}

export function loadState(path, commit8) {
  if (!existsSync(path)) return freshState(commit8);
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(`state file ${path} is unreadable (${err.message}); refusing to reset order tags`);
  }
  if (!parsed || parsed.version !== VERSION) {
    throw new Error(`state file ${path} has unsupported version ${parsed?.version}`);
  }
  if (!Number.isInteger(parsed.seq) || parsed.seq < 0) {
    throw new Error(`state file ${path} has a non-integer seq`);
  }
  // A different submitted commit changes the tag prefix. Keep the counter going so no
  // number is ever reused; old-commit tags simply stop being issued.
  parsed.commit8 = commit8;
  return parsed;
}

export function saveState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
}

/** Reserve the next tag. The caller must save the state before sending the order. */
export function nextClientOrderId(state, commit8) {
  state.seq += 1;
  return `mf1.${commit8}.${state.seq}`;
}
