// Sandbox entrypoint for predicted-perps-week-01 (program/v1, Node 22, standard library only).
//
// The grader runs this with no network and env_secrets: false. Its only job is to copy
// the bind receipt from /bot/PREDICTED.json to /output/PREDICTED.json, byte for byte.
// The live trading loop is node/bot.mjs, which runs on the entrant's own machine.

import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const source = join(botDir, 'PREDICTED.json');
const destination = join(outputDir, 'PREDICTED.json');

try {
  if (!existsSync(source)) throw new Error('PREDICTED.json is missing from the bot directory');
  const size = statSync(source).size;
  if (size <= 0) throw new Error('PREDICTED.json is empty');
  if (size > 16_384) throw new Error(`PREDICTED.json is ${size} bytes; the gate allows 16384`);

  // Parse before copying so a truncated receipt fails loudly here, not at grading.
  const receipt = JSON.parse(readFileSync(source, 'utf8'));
  if (!receipt || typeof receipt !== 'object') throw new Error('PREDICTED.json is not an object');
  if (typeof receipt.handle !== 'string' || receipt.handle.length === 0) {
    throw new Error('PREDICTED.json has no handle');
  }
  if (!receipt.receipt || typeof receipt.receipt.signature !== 'string') {
    throw new Error('PREDICTED.json has no signed receipt');
  }

  mkdirSync(outputDir, { recursive: true });
  copyFileSync(source, destination);
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${botDir}: ${err.message}`);
  process.exit(1);
}
