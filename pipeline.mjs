/**
 * Shared orchestration for the CLI and the web page.
 *
 * Deliberately free of DOM and Node APIs so both front ends drive the exact
 * same code — the only difference is which decoder backend `audio-decode`
 * selects (WebCodecs in a page, ffmpeg in Node).
 *
 * Two independent features sit on top of this:
 *   common themes   audio that repeats across episodes (themes, stings)
 *   general music   music within a single episode (interludes, songs, credits)
 */

import { EpisodeAnalyzer, Library, segmentEpisode, segmentBySeries, segmentHasDialog, DIALOG_THRESHOLD } from './src/index.mjs';
import { FEATURE_NAMES, NFEAT } from './src/features.mjs';
import {
  openAudioFile, cutFile, cutMp4File, remuxMedia, rangesFromSegments, readTagsFromMoov,
  outputExtensionFor, sniffContainer,
} from './audio-decode/src/index.mjs';

export { outputExtensionFor, sniffContainer };

/** Column index of the 4 Hz modulation energy — the speech cue. */
const MOD4 = FEATURE_NAMES.indexOf('mod4');

/**
 * Find the `moov` box by walking top-level headers only.
 *
 * A Blob is read through `slice`, so this touches a few hundred bytes rather
 * than the whole episode — and it has to walk at all because `moov` sits at the
 * END of these files, behind a 16 MB mdat.
 *
 * @returns {Promise<{start: number, end: number}|null>}
 */
async function findMoovBox(source) {
  let pos = 0;
  while (pos + 8 <= source.size) {
    const head = new Uint8Array(
      await source.slice(pos, Math.min(pos + 16, source.size)).arrayBuffer());
    if (head.length < 8) return null;

    const dv = new DataView(head.buffer, head.byteOffset, head.byteLength);
    let size = dv.getUint32(0);
    const type = String.fromCharCode(head[4], head[5], head[6], head[7]);
    let header = 8;
    if (size === 1) {                       // 64-bit size
      if (head.length < 16) return null;
      size = Number(dv.getBigUint64(8));
      header = 16;
    } else if (size === 0) {                // extends to end of file
      size = source.size - pos;
    }
    if (size < header || pos + size > source.size) return null;
    if (type === 'moov') return { start: pos, end: pos + size };
    pos += size;
  }
  return null;
}

/** The file's own title tag, or null when it carries none. */
export async function readTitleTag(source) {
  const moov = await findMoovBox(source);
  if (!moov) return null;
  const bytes = new Uint8Array(await source.slice(moov.start, moov.end).arrayBuffer());
  return readTagsFromMoov(bytes)['©nam'] ?? null;
}

/**
 * Rate-limit per-chunk progress.
 *
 * `onProgress` fires per chunk, and in the browser a chunk is a single AAC frame
 * — about 21 ms of audio. A 22-minute episode therefore produces on the order of
 * 60,000 callbacks, and every one of them rebuilds the file list. Report on a 1%
 * change instead, with a 100 ms floor so the meter still moves when progress
 * stalls inside a stage.
 *
 * Shared rather than private to the worker: the main-thread fallback in main.js
 * has exactly the same problem, for exactly the same reason.
 */
export function throttleProgress(post) {
  const STEP = 0.01, MIN_MS = 100;
  let lastP = -1, lastT = -Infinity;
  return (p) => {
    if (p === null) return;
    const now = performance.now();
    if (p - lastP < STEP && now - lastT < MIN_MS) return;
    lastP = p; lastT = now;
    post(p);
  };
}

/**
 * Decode and analyse one file. Phase 1 — heavy, and the unit of work for a
 * worker in the browser.
 */
export async function analyzeOne(source, id, opts = {}) {
  // cfa drives one of the general-music stage's two extra detectors. It needs
  // its own 11.025 kHz resample stream and costs ~1.4x the feature pass, so it
  // is opt-out rather than unconditional: `cfa: false` skips it. `dialog` costs
  // ~1.3s per 22-minute episode on top of that and its only job is to protect
  // proposed music from being cut, so it is on for the same reason.
  // `segments: false` is the themes-only mode: chroma + fingerprints are all
  // discovery needs, so skip the general-music feature/CFA/dialog passes. The
  // analyzer's finish() already knows how to omit them; this is the switch that
  // wires it through from the CLI.
  const segments = opts.segments !== false;
  const analyzer = new EpisodeAnalyzer({
    id, shares: opts.shares,
    cfa: segments && opts.cfa !== false,
    dialog: segments && opts.dialog !== false,
  });
  const t0 = performance.now();
  const { info, chunks, backend } = await openAudioFile(source, opts.decode);
  if (info?.duration) analyzer.expectedFrames = Math.round(info.duration * analyzer.targetSampleRate);

  for await (const chunk of chunks()) {
    analyzer.addChunk(chunk);
    opts.onProgress?.(analyzer.progress);
  }
  // Reading, demuxing and decoding end here, so the decode span has to be taken
  // BEFORE finish() — measuring it at the end (as this did) swallows the
  // features and fingerprints passes and reports the whole wall clock as
  // "decode". That is not a cosmetic error: the caller learns each backend's
  // real stage split from this number, so it was teaching the meter that decode
  // is ~66% of the work when it is ~49%, and every file after the first ran on
  // a corrupted model.
  const decodeMs = performance.now() - t0;
  // finish() must be given onProgress too: decode is only part of the work, so
  // without this the meter stops at the decode share and jumps to 100 when the
  // worker's 'done' message lands.
  const analysis = analyzer.finish({ segments, onProgress: opts.onProgress });
  analyzer.timings.decode = decodeMs;
  analysis.timings = analyzer.timings;
  analysis.info = info;
  analysis.backend = backend;
  return analysis;
}

/**
 * Recurring-asset discovery plus chroma refinement. Phase 2 — cheap, and needs
 * every episode at once.
 * @param {number} [opts.topN] keep only the N most prevalent assets
 */
export function discoverAssets(analyses, opts = {}) {
  const library = libraryFor(analyses);
  const discovery = library.discover(opts.discover);
  const assets = library.refine(discovery.candidates, opts.refine);
  return { library, discovery, assets, topN: opts.topN ?? assets.length };
}

/** A Library over already-analysed episodes, without running discovery. */
export function libraryFor(analyses) {
  const library = new Library();
  for (const a of analyses) library.add(a);
  return library;
}

/**
 * What the general-music stage calibrates on when there is no common clip.
 *
 * Discovery matches episodes against each other, so a single file has nothing
 * to be matched against and no theme to learn from. But the general-music stage
 * is per-episode and should not depend on that, so it needs an example it can
 * find on its own: the 10 seconds that are loudest and least syllable-modulated,
 * scored `level - 30 * mod4`, where mod4 is the 4 Hz modulation energy that
 * marks speech. That is the audio most obviously *foreground music*, which is
 * what this stage is looking for — its level gate already assumes the music
 * worth removing is the foreground kind.
 *
 * The obvious alternative, the end credits, measures far worse. On this corpus
 * the credits' mod4 (0.240) sits barely above non-music audio (0.195), so
 * calibrating on them teaches the discriminant that music may be that
 * speech-like, and dialogue-under-music starts to pass.
 *
 * Measured over 18 episodes against what the theme calibration finds — "music"
 * is what both agree on, "not music" is what only this proposes:
 *
 *   exemplar            separation   music   not music
 *   theme (reference)         1.63   1417s          0s
 *   end credits, 45s          0.86   1176s       1930s
 *   this                      1.81   1029s         66s
 *
 * Every window length from 10s to 30s and every weight from 10 to 60 kept the
 * known false positive out, so this is a plateau rather than a tuned point.
 */
export function foregroundMusicExemplar(analyses, opts = {}) {
  const wantSec = opts.seconds ?? 10;
  const mod4Weight = opts.mod4Weight ?? 30;
  const episodes = [];
  for (const a of analyses) {
    const F = a.features;
    if (!F?.feats || !(F.nFrames > 0)) continue;
    const fps = F.frameRate;
    // Never take more than half the episode: the rest is the negative class.
    const n = Math.min(Math.round(wantSec * fps), Math.floor(F.nFrames / 2));
    if (n < Math.round(4 * fps)) continue;        // too short to hold an example

    let best = 0, bestScore = -Infinity;
    const step = Math.max(1, Math.round(fps / 2));
    for (let start = 0; start + n <= F.nFrames; start += step) {
      let score = 0;
      for (let t = start; t < start + n; t++) {
        score += F.feats[t * NFEAT] - mod4Weight * F.feats[t * NFEAT + MOD4];
      }
      if (score > bestScore) { bestScore = score; best = start; }
    }
    episodes.push({ id: a.id, start: best / fps, end: (best + n) / fps, present: true });
  }
  return episodes.length ? [{ kind: 'foreground-music', episodes }] : [];
}

/** The detected region of an asset's example episode — what a play button plays. */
export function exampleRegion(asset) {
  const ref = asset.episodes.find((e) => e.isReference)
    ?? asset.episodes.find((e) => e.present !== false && e.start != null);
  if (!ref || ref.start == null) return null;
  return { id: ref.id, start: ref.start, end: ref.end };
}

/** Does `seg` share any audio with one of `ranges`? */
const overlapsAny = (seg, ranges) => ranges.some(([a, b]) => seg.start < b && a < seg.end);

/**
 * Per-episode music ranges, calibrated on the detected regions of one or more
 * assets. Using several as positives gives the discriminant more to learn from
 * than a single exemplar.
 *
 * @param {import('./src/library.mjs').Library} library
 * @param {object[]} assets
 * @param {Map<string, Array<[number, number]>>} [opts.exclude]
 *        per episode, audio already being cut for another reason. Segments
 *        overlapping any of it are dropped, so the same seconds are never
 *        proposed twice.
 */
export function musicRangesFor(library, assets, opts = {}) {
  const positives = new Map();
  for (const a of assets) {
    for (const e of a.episodes) {
      if (e.present === false || e.start == null) continue;
      if (!positives.has(e.id)) positives.set(e.id, []);
      positives.get(e.id).push([e.start, e.end]);
    }
  }
  const out = [];
  for (const [id, ranges] of positives) {
    const ep = library.episodes.get(id);
    if (!ep?.features) continue;
    try {
      // levelSlack: proposed music must be within 8 dB of the level of the music
      // exemplars. Music the user wants gone is foreground music; the false
      // positives are quiet passages that merely resemble it in timbre, which is
      // the audio that should stay.
      const segOpts = { levelSlack: 8, ...opts.segment };
      const { segments, calibration } = segmentEpisode(ep, ranges, segOpts);
      let merged = segments;
      let extraError = null;
      if (opts.extraDetectors !== false) {
        try {
          merged = withExtraDetectors(ep, ranges, segments, segOpts);
        } catch (err) {
          // An extra detector failing must not cost the episode its exemplar
          // segments: they were computed successfully and are strictly better
          // than proposing nothing. Surfaced rather than swallowed.
          extraError = err.message;
        }
      }
      const taken = opts.exclude?.get(id);
      const kept = taken?.length ? merged.filter((s) => !overlapsAny(s, taken)) : merged;
      // Dialog-over-music: mark, do not decide. Removing music that has speech
      // over it takes the speech with it, so the caller is told which segments
      // those are. The segment is still proposed: at 0.84 precision, protecting
      // every flagged one would hold back a sixth of the music for nothing.
      const withDialog = ep.dialog
        ? kept.map((s) => ({ ...s, ...segmentHasDialog(ep.dialog, ep.features.frameRate, s.start, s.end, opts.dialogThreshold ?? DIALOG_THRESHOLD) }))
        : kept;
      // separation says how well the exemplar separated music from everything
      // else in this episode, so a weak one is worth surfacing: the single-file
      // fallback measures near the theme, but that is not guaranteed.
      out.push({
        id, segments: withDialog, ranges: rangesFromSegments(withDialog),
        separation: calibration.separation, extraError,
      });
    } catch (err) {
      out.push({ id, segments: [], ranges: [], error: err.message });
    }
  }
  return out;
}

/** Column index of the chroma self-similarity feature. */
const CHROMA_SELF = FEATURE_NAMES.indexOf('chromaSelf');

/**
 * Union the exemplar-driven segments with two single-feature detectors.
 *
 * The exemplar detector ("does this look like the title theme?") is the most
 * precise thing here but it only fires on music that resembles the theme, so it
 * misses cues, interludes and songs. Both extras ask a narrower question of one
 * series each, thresholded at their own midpoint between "like the music
 * exemplars" and "like the rest of the episode":
 *
 *   chromaSelf  harmony that holds still and repeats
 *   CFA         a sustained narrow-band tone, level-invariant (see computeCFA)
 *
 * Measured on 56 hand-judged rows across three episodes, each detector alone
 * scores 100% precision and the two are close to disjoint: they add 4 and 4
 * unique music rows respectively, and 1 row in common. Together the union goes
 * from 11 hits / 0 false alarms (exemplar alone) to 20 / 0.
 *
 * No widening: an extra is dropped when it overlaps anything already kept. The
 * extras' bounds are wider than the exemplar's on rows they agree about, and a
 * single verdict per row does not certify that the extra seconds are music —
 * 53% of the union's added seconds would be that kind of widening. Filling only
 * the gaps keeps every second attributable to a segment some detector found on
 * its own.
 */
function withExtraDetectors(ep, ranges, base, segOpts) {
  const F = ep.features;
  const extras = [];
  if (ep.cfa?.length === F.nFrames) {
    extras.push(segmentBySeries(ep, ranges, ep.cfa, { ...segOpts, direction: 1 }));
  }
  const chromaSelf = new Float32Array(F.nFrames);
  for (let t = 0; t < F.nFrames; t++) chromaSelf[t] = F.feats[t * NFEAT + CHROMA_SELF];
  extras.push(segmentBySeries(ep, ranges, chromaSelf, { ...segOpts, direction: 1 }));

  const kept = [...base];
  for (const group of extras) {
    for (const s of group) {
      if (kept.some((k) => s.start < k.end && k.start < s.end)) continue;
      kept.push(s);
    }
  }
  kept.sort((a, b) => a.start - b.start);
  return kept;
}

/** Cut and re-mux one file. Returns encoded bytes. */
export function renderCut(sourceBytes, ranges, opts = {}) {
  return cutFile(sourceBytes, ranges, opts);
}

/**
 * Cut a file held as a Blob/File.
 *
 * Video goes through `cutMp4File`, which reads only the `moov` box and assembles
 * the output from file slices — a multi-gigabyte episode never has its `mdat`
 * copied into memory. Everything else is small enough to take the byte path.
 *
 * @returns {Promise<{out: Blob|Uint8Array, info: object}>}
 */
export async function renderCutFile(source, ranges, opts = {}) {
  const isBlob = typeof Blob !== 'undefined' && source instanceof Blob;
  const blob = isBlob ? source : new Blob([source]);
  const head = new Uint8Array(await blob.slice(0, 64).arrayBuffer());
  const container = opts.container ?? sniffContainer(head);
  const ebml = container === 'matroska' || container === 'webm';
  const wantVideo = !!opts.video;

  if (ebml) {
    // Our cutter works on ISO-BMFF sample tables. An MKV/WebM file — video or
    // audio-only — is moved through MP4 losslessly, cut there, and moved back
    // to its own container. The conversions are forced copies; a codec that
    // cannot be copied fails loudly rather than being transcoded.
    const target = container === 'webm' ? 'webm' : 'mkv';
    const mp4 = await remuxMedia(blob, 'mp4');
    const cut = await cutMp4File(mp4, ranges, { ...opts, video: wantVideo });
    const cutBytes = cut.out ?? cut.bytes;
    if (!cutBytes) throw new Error('cut produced no output');
    const cutBlob = cutBytes instanceof Blob ? cutBytes : new Blob([cutBytes], { type: 'video/mp4' });
    const out = await remuxMedia(cutBlob, target);
    return {
      out,
      info: { ...cut.info, container, outputExtension: target, video: wantVideo },
    };
  }

  if (container === 'mp4') {
    if (wantVideo) {
      const cut = await cutMp4File(blob, ranges, opts);
      if (opts.outputFormat === 'mov') {
        const out = await remuxMedia(cut.out, 'mov');
        return { out, info: { ...cut.info, container: 'mov', outputExtension: 'mov' } };
      }
      if (opts.outputFormat === 'm4v') {
        return { out: cut.out, info: { ...cut.info, outputExtension: 'm4v' } };
      }
      return { out: cut.out, info: cut.info };
    }
    // Audio-only ISO-BMFF: cutAudio produces an M4A. When the caller wants the
    // original container (in-place CLI replacement), remux back to MOV/MP4.
    const cut = cutFile(new Uint8Array(await blob.arrayBuffer()), ranges, opts);
    if (opts.outputFormat === 'mov') {
      const out = await remuxMedia(new Blob([cut.bytes], { type: 'audio/mp4' }), 'mov');
      return { out, info: { ...cut.info, container: 'mov', outputExtension: 'mov' } };
    }
    if (opts.outputFormat === 'mp4' || opts.outputFormat === 'm4v') {
      const out = await remuxMedia(new Blob([cut.bytes], { type: 'audio/mp4' }), 'mp4');
      return { out, info: { ...cut.info, container: 'mp4', outputExtension: opts.outputFormat } };
    }
    return { out: new Blob([cut.bytes], { type: 'audio/mp4' }), info: cut.info };
  }

  const bytes = source instanceof Uint8Array
    ? source
    : new Uint8Array(await blob.arrayBuffer());
  const { bytes: out, info } = cutFile(bytes, ranges, opts);
  return { out, info };
}

/* ------------------------------------------------------------- preview -- */

const concat = (arrays) => {
  const n = arrays.reduce((s, a) => s + a.length, 0);
  const out = new Float32Array(n);
  let o = 0;
  for (const a of arrays) { out.set(a, o); o += a.length; }
  return out;
};

/** Minimal RIFF/WAVE writer — 16-bit PCM, interleaved. */
export function encodeWav(planes, sampleRate) {
  const channels = planes.length;
  const frames = Math.min(...planes.map((p) => p.length));
  const bytes = frames * channels * 2;
  const buf = new ArrayBuffer(44 + bytes);
  const dv = new DataView(buf);
  const str = (off, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i)); };

  str(0, 'RIFF'); dv.setUint32(4, 36 + bytes, true); str(8, 'WAVE');
  str(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true);
  dv.setUint16(22, channels, true); dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * channels * 2, true);
  dv.setUint16(32, channels * 2, true); dv.setUint16(34, 16, true);
  str(36, 'data'); dv.setUint32(40, bytes, true);

  let o = 44;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < channels; c++) {
      const v = Math.max(-1, Math.min(1, planes[c][i]));
      dv.setInt16(o, v < 0 ? v * 0x8000 : v * 0x7fff, true);
      o += 2;
    }
  }
  return new Uint8Array(buf);
}

/**
 * Decode just a time range and return it as a WAV blob URL — what the play
 * buttons use. Cheap because the demuxer hands the decoder only the frames
 * covering that span (12s of decode, not 22 minutes).
 */
export async function extractClipWav(source, startSec, endSec, opts = {}) {
  const { chunks } = await openAudioFile(source, {
    ...opts.decode,
    fromSeconds: startSec,
    toSeconds: endSec,
  });
  const parts = [];
  let sampleRate = 0, channels = 0;
  for await (const c of chunks()) {
    sampleRate = c.sampleRate;
    channels = c.numberOfChannels;
    if (!parts.length) for (let i = 0; i < channels; i++) parts.push([]);
    if (c.format === 'f32-planar') {
      for (let ch = 0; ch < channels; ch++) parts[ch].push(c.data[ch]);
    } else {
      for (let ch = 0; ch < channels; ch++) {
        const n = c.numberOfFrames;
        const arr = new Float32Array(n);
        for (let i = 0; i < n; i++) arr[i] = c.data[i * channels + ch];
        parts[ch].push(arr);
      }
    }
  }
  if (!sampleRate || !parts.length) throw new Error('nothing decoded in that range');
  const planes = parts.map(concat);
  const wav = encodeWav(planes, sampleRate);
  return {
    wav,
    blob: new Blob([wav], { type: 'audio/wav' }),
    sampleRate,
    channels,
    duration: Math.min(...planes.map((p) => p.length)) / sampleRate,
  };
}

