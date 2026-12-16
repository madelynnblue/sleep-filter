/**
 * Worker thread for the local CLI server.
 *
 * Two job kinds:
 *   analyze  decode/features for one file (Node ffmpeg backend), transfer the
 *            feature buffers back to the server;
 *   cut      write a cut copy to a temp path beside the original, for the
 *            server to swap in atomically.
 *
 * Keeping the expensive work in workers lets the HTTP server stay responsive
 * while several files run in parallel.
 */

import { parentPort } from 'node:worker_threads';
import { readFile, writeFile } from 'node:fs/promises';
import { analyzeOne, throttleProgress, renderCutFile } from './pipeline.mjs';

parentPort.on('message', async (msg) => {
  const { id } = msg;
  try {
    if (msg.type === 'analyze') {
      const analysis = await analyzeOne(msg.path, msg.fileId, {
        segments: msg.analysis !== 'themes',
        onProgress: throttleProgress((p) => {
          parentPort.postMessage({ id, type: 'progress', progress: p ?? 0 });
        }),
      });
      const seen = new Set();
      const buffers = [];
      const push = (v) => {
        if (!ArrayBuffer.isView(v) || seen.has(v.buffer)) return;
        seen.add(v.buffer);
        buffers.push(v.buffer);
      };
      push(analysis.chroma?.C);
      push(analysis.features?.feats);
      push(analysis.features?.logRms);
      push(analysis.cfa);
      push(analysis.dialog?.mod4);
      push(analysis.dialog?.modSpeech);
      push(analysis.dialog?.bandSync);
      push(analysis.dialog?.periodicity);
      parentPort.postMessage({ id, type: 'result', analysis }, buffers);
      return;
    }

    if (msg.type === 'cut') {
      const bytes = await readFile(msg.path);
      const blob = new Blob([bytes]);
      const { out, info } = await renderCutFile(blob, msg.ranges, msg.opts);
      const output = out instanceof Blob
        ? new Uint8Array(await out.arrayBuffer())
        : out;
      await writeFile(msg.tempPath, output);
      parentPort.postMessage({ id, type: 'result', info });
      return;
    }

    throw new Error(`unknown worker job: ${msg.type}`);
  } catch (err) {
    parentPort.postMessage({ id, type: 'error', message: err?.message ?? String(err) });
  }
});
