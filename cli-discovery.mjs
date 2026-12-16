/**
 * Parallel phase-2 discovery for the local CLI.
 *
 * Discovery is all-pairs: every episode pair contributes offset-consensus
 * peaks. The browser runs that synchronously, but a CLI season can have many
 * episodes, so this splits the pair work across worker threads. Each worker
 * keeps its own slice of the filtered fingerprint maps for the whole run and
 * receives only the reference map for each trial; the main thread chooses
 * references, aggregates the returned peaks, and ranks the result.
 *
 * The pure discovery functions live in src/discovery.mjs; this file is the
 * Node-only orchestration around them.
 */

import { Worker } from 'node:worker_threads';
import {
  prepareDiscovery, aggregatePeaks, finishDiscovery,
} from './src/discovery.mjs';

function spawnDiscoveryWorker(entries, cfg) {
  const worker = new Worker(new URL('./cli-discovery-worker.mjs', import.meta.url), { type: 'module' });
  const pending = new Map();
  let nextId = 1;
  let failed = false;
  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const fail = (err) => {
    if (failed) return;
    failed = true;
    rejectReady?.(err);
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  };
  worker.on('message', (m) => {
    if (m.type === 'ready') {
      resolveReady?.();
      return;
    }
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.type === 'error') p.reject(new Error(m.message));
    else p.resolve(m.peaks ?? []);
  });
  worker.on('error', fail);
  worker.on('exit', (code) => {
    if (code !== 0) fail(new Error(`discovery worker exited ${code}`));
  });
  worker.postMessage({ type: 'init', entries, cfg });
  return {
    ready,
    trial(ref) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        worker.postMessage({ type: 'trial', id, ref });
      });
    },
    terminate() {
      try { worker.terminate(); } catch { /* already gone */ }
    },
  };
}

/**
 * @param {object[]} analyses  phase-1 analyses (must have fingerprints)
 * @param {{jobs?: number}} [opts]
 * @returns {Promise<object>} same shape as discover()
 */
export async function discoverParallel(analyses, opts = {}) {
  const jobs = Math.max(1, Number(opts.jobs) || 1);
  const episodes = analyses.map((a) => {
    const f = a.fingerprints;
    if (!f) throw new Error(`episode "${a.id}" has no fingerprints`);
    return { id: a.id, hashTimes: f.hashTimes, frameRate: f.frameRate, duration: f.duration };
  });
  const prepared = prepareDiscovery(episodes, opts.discover ?? {});
  if (!prepared.refList.length) return finishDiscovery(prepared, [], opts.discover ?? {});

  const N = episodes.length;
  // One worker per four episodes, capped at 16: enough to overlap the pair
  // work without making the one-time map transfer dominate a short season.
  const workerCount = Math.min(jobs, Math.max(1, Math.ceil(N / 4)), 16);
  const per = Math.ceil(N / workerCount);
  const chunks = [];
  for (let start = 0; start < N; start += per) {
    const entries = [];
    for (let i = start; i < Math.min(N, start + per); i++) {
      entries.push({ index: i, id: episodes[i].id, frameRate: episodes[i].frameRate, map: prepared.maps[i] });
    }
    chunks.push(entries);
  }

  const workers = chunks.map((entries) => spawnDiscoveryWorker(entries, prepared.cfg));
  try {
    await Promise.all(workers.map((w) => w.ready));
    const runs = [];
    for (const r of prepared.refList) {
      const ref = {
        index: r, id: episodes[r].id, frameRate: episodes[r].frameRate, map: prepared.maps[r],
      };
      const chunkPeaks = await Promise.all(workers.map((w) => w.trial(ref)));
      runs.push(aggregatePeaks(episodes, r, chunkPeaks.flat(), prepared.cfg));
    }
    return finishDiscovery(prepared, runs, opts.discover ?? {});
  } finally {
    for (const w of workers) w.terminate();
  }
}
