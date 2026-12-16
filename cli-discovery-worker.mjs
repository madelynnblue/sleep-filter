/**
 * Worker thread for cli-discovery.mjs.
 *
 * It holds a contiguous slice of the filtered fingerprint maps, then for each
 * reference trial returns the per-pair peaks for its slice. Keeping the maps
 * resident avoids copying the whole corpus for every reference trial.
 */

import { parentPort } from 'node:worker_threads';
import { peaksForPair } from './src/discovery.mjs';

let entries = [];
let cfg = null;

parentPort.on('message', (msg) => {
  try {
    if (msg.type === 'init') {
      entries = msg.entries;
      cfg = msg.cfg;
      parentPort.postMessage({ type: 'ready' });
      return;
    }
    if (msg.type === 'trial') {
      const peaks = [];
      for (const entry of entries) {
        if (entry.index === msg.ref.index) continue;
        peaks.push(...peaksForPair(msg.ref, entry, cfg));
      }
      parentPort.postMessage({ id: msg.id, type: 'result', peaks });
      return;
    }
    throw new Error(`unknown discovery job: ${msg.type}`);
  } catch (err) {
    parentPort.postMessage({ id: msg.id, type: 'error', message: err?.message ?? String(err) });
  }
});
