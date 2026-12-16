/**
 * Lossless cutting.
 *
 * Because the decode package already parses the full sample table, removing
 * music is just *selecting samples by timestamp and re-muxing* — no decode, no
 * re-encode, no generation loss. The original AAC bitstream is preserved
 * exactly; only whole frames are dropped.
 *
 * Granularity is therefore one AAC frame (1024 samples ≈ 21 ms at 48 kHz). Cuts
 * snap to frame boundaries, and the real removed span is reported so the caller
 * can see the difference from what they asked for.
 *
 * Pure JS, no dependencies, browser-safe.
 */

import { demuxMp4, boxes } from './mp4.mjs';
import { demuxFlac, muxFlac } from './flac.mjs';
import { demuxMp3, muxMp3 } from './mp3.mjs';
import { demuxWav, demuxAiff, selectPcmFrames, muxPcm } from './pcm.mjs';
import { muxAudioMp4, muxMp4 } from './mux.mjs';
import { sniffContainer } from './container.mjs';
import { HEAD_BYTES } from './source.mjs';

/** Sort and merge overlapping [start, end) ranges in seconds. */
export function normalizeRanges(ranges) {
  const list = (ranges ?? [])
    .map((r) => (Array.isArray(r) ? { start: r[0], end: r[1] } : r))
    .filter((r) => Number.isFinite(r.start) && Number.isFinite(r.end) && r.end > r.start)
    .sort((a, b) => a.start - b.start);
  const out = [];
  for (const r of list) {
    const last = out[out.length - 1];
    if (last && r.start <= last.end) last.end = Math.max(last.end, r.end);
    else out.push({ ...r });
  }
  return out;
}

const overlaps = (a, b, ranges) => {
  for (const r of ranges) if (a < r.end && b > r.start) return true;
  return false;
};

/** Turn analysis segments ({start,end}) into cut ranges. */
export const rangesFromSegments = (segments) =>
  (segments ?? []).map((s) => [s.start, s.end]);

/**
 * Split a demuxed track's samples into kept/removed by time range.
 * @param {object} demuxed  output of demuxMp4
 * @param {Array} ranges    [{start,end}] in seconds
 * @param {{mode?: 'remove'|'keep'}} [opts]
 *        remove = drop samples inside the ranges (strip the music)
 *        keep   = drop samples outside them (extract the music)
 */
export function selectSamples(demuxed, ranges, opts = {}) {
  const { mode = 'remove' } = opts;
  const timescale = demuxed.track.timescale;
  const list = normalizeRanges(ranges);
  const kept = [], removed = [];

  for (const s of demuxed.samples) {
    const t0 = s.timestamp / timescale;
    const t1 = (s.timestamp + s.duration) / timescale;
    const hit = overlaps(t0, t1, list);
    const keep = mode === 'remove' ? !hit : hit;
    (keep ? kept : removed).push(s);
  }

  const durOf = (arr) => arr.reduce((n, s) => n + s.duration, 0) / timescale;
  return {
    kept,
    removed,
    keptSeconds: durOf(kept),
    removedSeconds: durOf(removed),
    requestedSeconds: list.reduce((n, r) => n + (r.end - r.start), 0),
  };
}

/**
 * Cut music out of an encoded audio file, losslessly.
 *
 * @param {Uint8Array} source  the whole encoded file
 * @param {Array} ranges       music ranges, seconds
 * @param {{mode?: 'remove'|'keep'}} [opts]
 * @returns {{bytes: Uint8Array, info: object}}
 */
export function cutAudio(source, ranges, opts = {}) {
  const container = opts.container ?? sniffContainer(source.subarray(0, HEAD_BYTES));
  // There is a demuxer for these (see matroska.mjs) but no muxer: cutting works
  // by rebuilding a sample table, and Matroska's equivalent — packet selection
  // with retimed clusters and Opus pre-skip — is not written. Say that, rather
  // than letting demuxMp4 report a missing moov box for a file that never had one.
  if (container === 'matroska' || container === 'webm') {
    throw new Error(`cutAudio: cutting ${container} is not implemented — MP4, FLAC, MP3, WAV and AIFF re-mux losslessly; MKV/WebM video uses the same-format remux path in pipeline.renderCutFile`);
  }
  // PCM needs no frames list and no muxer: it is byte-addressable, so the cut is
  // arithmetic on the header and a concatenation of the kept bytes.
  if (container === 'wav' || container === 'aiff') return cutPcm(source, ranges, opts, container);
  const demuxed = opts.demuxed ?? (container === 'flac' ? demuxFlac(source)
    : container === 'mp3' ? demuxMp3(source)
    : demuxMp4(source));
  if (demuxed.fragmented) {
    throw new Error('cutAudio: fragmented MP4 is not supported (the fallback decoder can re-encode instead)');
  }
  if (!demuxed.samples.length) throw new Error('cutAudio: no audio samples found');

  const sel = selectSamples(demuxed, ranges, opts);
  if (!sel.kept.length) throw new Error('cutAudio: every sample would be removed — refusing to write an empty file');

  let bytes;
  if (container === 'flac') {
    // Frames are independent, so dropping whole ones is lossless.
    bytes = muxFlac(source, demuxed, sel.kept);
  } else if (container === 'mp3') {
    // Frame splicing: the bit reservoir means the first frame after a cut can
    // reference bytes that are no longer there. A few milliseconds, and
    // inherent to cutting MP3 without re-encoding.
    bytes = muxMp3(source, demuxed, sel.kept);
  } else {
    // The priming trim only applies if the original first sample survived. If
    // the cut removed the head, the new first frame carries no encoder delay.
    const keptHead = sel.kept[0] === demuxed.samples[0];
    bytes = muxAudioMp4(source, demuxed.track, sel.kept, {
      ...opts,
      editMediaTime: keptHead ? demuxed.track.editMediaTime : 0,
      // tags travel with the audio: the cut is the same episode, so its title,
      // artist, track number and so on still describe it
      udta: demuxed.udtaRaw,
    });
  }
  const ts = demuxed.track.timescale;
  const frameSec = demuxed.samples[0].duration / ts;

  const sourceSeconds = demuxed.samples.reduce((n, s) => n + s.duration, 0) / ts;
  return {
    bytes,
    info: {
      mode: opts.mode ?? 'remove',
      sourceSeconds,
      outputSeconds: sel.keptSeconds,
      removedSeconds: sel.removedSeconds,
      requestedSeconds: sel.requestedSeconds,
      // how far the frame-boundary snap moved the total removed span
      snapSeconds: sel.removedSeconds - sel.requestedSeconds,
      frameSeconds: frameSec,
      keptSamples: sel.kept.length,
      removedSamples: sel.removed.length,
      sampleRate: demuxed.track.sampleRate,
      channels: demuxed.track.channels,
      codec: demuxed.track.codec,
      // What the output actually is, which is not always what came in: an MP4
      // that held video comes back as an audio-only MP4.
      container,
      outputExtension: outputExtensionFor(source),
    },
  };
}

/** Cut uncompressed PCM. Exact, codec-free, and needs no muxer. */
function cutPcm(source, ranges, opts, container) {
  const demuxed = container === 'wav' ? demuxWav(source) : demuxAiff(source);
  const kept = selectPcmFrames(demuxed.pcm, ranges, opts);
  if (!kept.length) throw new Error('cutAudio: every sample would be removed — refusing to write an empty file');

  const keptFrames = kept.reduce((n, [a, b]) => n + (b - a), 0);
  const total = demuxed.pcm.frameCount;
  return {
    bytes: muxPcm(source, demuxed, kept),
    info: {
      mode: opts.mode ?? 'remove',
      sourceSeconds: total / demuxed.track.sampleRate,
      outputSeconds: keptFrames / demuxed.track.sampleRate,
      removedSeconds: (total - keptFrames) / demuxed.track.sampleRate,
      requestedSeconds: (opts.requestedSeconds ?? 0),
      snapSeconds: 0,                       // PCM snaps to the sample, not to a frame
      frameSeconds: 1 / demuxed.track.sampleRate,
      keptSamples: keptFrames,
      removedSamples: total - keptFrames,
      sampleRate: demuxed.track.sampleRate,
      channels: demuxed.track.channels,
      codec: demuxed.track.codec,
      container,
      outputExtension: outputExtensionFor(source),
    },
  };
}

/**
 * The extension an output will carry, decided by the container that came in.
 *
 * An audio-only MP4 output is an m4a whatever the input was called. A video
 * input keeps its picture and its container: MP4 returns mp4, MOV returns mov,
 * M4V returns m4v, and Matroska/WebM return their own extensions. Pass
 * `{ video: true, name }`; the name is what distinguishes MOV from MP4 inside
 * the ISO-BMFF family. Single source of truth so the page can name a file
 * before cutting it, and the cut agrees.
 */
export function outputExtensionFor(source, opts = {}) {
  const container = sniffContainer(source.subarray(0, HEAD_BYTES));
  if (container === 'matroska') return 'mkv';
  if (container === 'webm') return 'webm';
  if (container === 'flac') return 'flac';
  if (container === 'mp3') return 'mp3';
  if (container === 'wav') return 'wav';
  if (container === 'aiff') return 'aiff';
  if (opts.video) {
    // Keep the input's container where it has one. QuickTime and MP4 are the
    // same ISO-BMFF family but not the same output: MOV is remuxed back with
    // Mediabunny so the result really is QuickTime. A .m4v is MP4 bytes with
    // a different extension.
    if (/\.mov$/i.test(opts.name ?? '')) return 'mov';
    if (/\.m4v$/i.test(opts.name ?? '')) return 'm4v';
    return 'mp4';
  }
  return 'm4a';
}

/* ---------------------------------------------------------------- video -- */

const clampNum = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Largest value in a sorted array that is <= v, or null. */
function lastAtMost(sorted, v) {
  let lo = 0, hi = sorted.length - 1, found = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] <= v) { found = sorted[mid]; lo = mid + 1; }
    else hi = mid - 1;
  }
  return found;
}

/** Smallest value in a sorted array that is >= v, or null. */
function firstAtLeast(sorted, v) {
  let lo = 0, hi = sorted.length - 1, found = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] >= v) { found = sorted[mid]; hi = mid - 1; }
    else lo = mid + 1;
  }
  return found;
}

/** Nearest frame boundary to a media time. `bounds` has samples.length + 1 entries. */
function nearestBoundary(bounds, target) {
  let lo = 0, hi = bounds.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (bounds[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  // `lo` is the first boundary >= target; the one before it may be closer
  if (lo > 0 && Math.abs(bounds[lo - 1] - target) <= Math.abs(bounds[lo] - target)) return lo - 1;
  return lo;
}

/**
 * Move each cut edge to a keyframe.
 *
 * `out` grows the removed span to the keyframes that enclose it, so a little
 * scene is removed along with the music but the picture can resume exactly
 * where the audio does. `in` shrinks it to the keyframes inside it, so a little
 * music survives at each edge instead. There is no third option that keeps both
 * edges exact without re-encoding the boundary GOPs.
 */
function snapRangesToKeyframes(ranges, keyTimes, totalUnits, timescale, snap) {
  const out = [];
  for (const r of normalizeRanges(ranges)) {
    const a = clampNum(r.start * timescale, 0, totalUnits);
    const b = clampNum(r.end * timescale, 0, totalUnits);
    if (b - a < 1) continue;

    let start, end;
    if (snap === 'in') {
      start = firstAtLeast(keyTimes, a);
      end = lastAtMost(keyTimes, b);
      if (start === null || end === null) continue;
    } else {
      start = lastAtMost(keyTimes, a);
      end = firstAtLeast(keyTimes, b);
      if (start === null) start = 0;
      if (end === null) end = totalUnits;
    }
    // A keyframe can sit just past the track's visible end; clamp so the
    // reported removal cannot exceed the picture that exists.
    start = clampNum(start, 0, totalUnits);
    end = clampNum(end, 0, totalUnits);
    if (end <= start) continue;
    out.push({ start, end });
  }
  // merged again: two music cues inside one GOP become one cut
  const merged = [];
  for (const r of out.sort((x, y) => x.start - y.start)) {
    const last = merged[merged.length - 1];
    if (last && r.start <= last.end) last.end = Math.max(last.end, r.end);
    else merged.push({ ...r });
  }
  return merged;
}

/** The kept spans of [0, total), the complement of the removed ones. */
function keptSpans(removed, totalUnits) {
  const spans = [];
  let at = 0;
  for (const r of removed) {
    if (r.start > at) spans.push({ start: at, end: r.start });
    at = Math.max(at, r.end);
  }
  if (at < totalUnits) spans.push({ start: at, end: totalUnits });
  return spans;
}

/**
 * Drop the video samples covered by `removed`, and retime the rest.
 *
 * Every cut edge is a keyframe presentation time, so no kept span begins on a
 * frame that needs a reference from the removed GOP. Both dts and cts are
 * shifted by the same amount, which leaves the composition offsets untouched —
 * the B-frame pattern is preserved exactly rather than re-derived.
 */
function cutVideoSamples(samples, editMediaTime, removed) {
  const kept = [];
  const dropped = [];
  const removedBefore = (d) => {
    let n = 0;
    for (const r of removed) {
      if (r.end <= d) n += r.end - r.start;
      else break;
    }
    return n;
  };

  for (const s of samples) {
    const d = s.cts - editMediaTime;
    const end = d + s.duration;
    const hit = removed.some((r) => d < r.end && end > r.start);
    if (hit) { dropped.push(s); continue; }
    const shift = removedBefore(d);
    kept.push({ ...s, newDts: s.timestamp - shift, newCts: s.cts - shift });
  }
  if (!kept.length) throw new Error('cutVideo: every video frame would be removed — refusing to write an empty picture');

  // Normalise dts to start at 0. Usually it already does: a keyframe at display
  // S has dts S, and removing [0,S) subtracts exactly S. The shift exists for
  // sources whose edit list and composition offsets disagree.
  const shift = -kept[0].newDts;
  for (const s of kept) { s.newDts += shift; s.newCts += shift; }
  const editOut = editMediaTime + shift;

  // Each kept span after a cut must begin with a sync sample. The check is on
  // the frame at each removed range's end, not on the first *visible* frame: a
  // file trimmed with an edit list can begin with pre-roll frames that are
  // decoded before the first visible keyframe, and those are meant to stay.
  const keyDisplays = new Set(kept.filter((s) => s.sync).map((s) => s.newCts - editOut));
  for (const r of removed) {
    // A cut that runs to the end has no following span to validate.
    if (!kept.some((s) => s.newCts - editOut >= r.end)) continue;
    const expected = r.end - removedBefore(r.end);
    if (!keyDisplays.has(expected)) {
      throw new Error('cutVideo: a cut would start on a non-keyframe');
    }
  }

  // Durations come from the retimed dts; the final one is the source's.
  for (let i = 0; i < kept.length; i++) {
    const dur = i + 1 < kept.length ? kept[i + 1].newDts - kept[i].newDts : kept[i].duration;
    if (!(dur > 0)) throw new Error('cutVideo: retimed video would have a non-positive frame duration');
    kept[i].duration = dur;
    kept[i].cttsOffset = kept[i].newCts - kept[i].newDts;
  }
  return { kept, dropped, editMediaTime: editOut };
}

/**
 * Pick the audio frames that go with each kept video span.
 *
 * Audio frames are ~21 ms and keyframes are seconds apart, so the two grids
 * cannot agree exactly. The number of frames kept for a span comes from the
 * *cumulative* rounded output position, not from that span's own end: rounding
 * each end independently rounds up every 2 s span on a 48 kHz track, which put
 * every following splice one frame further ahead. The start index is still
 * chosen from the original timeline, so the content stays aligned. The result
 * is an output position within half an audio frame at every splice, and an
 * error that cannot grow with the number of cuts.
 */
function cutAudioForVideo(samples, spans, videoTimescale, audioTimescale, editMediaTime, headKept) {
  if (!samples.length) return { kept: [], starts: [], spans: 0, editMediaTime: 0 };
  const frameUnits = samples[0].duration;
  const editFrames = Math.round(editMediaTime / frameUnits);
  const outEdit = headKept ? editMediaTime : 0;
  const toAudio = audioTimescale / videoTimescale;
  const sourceIndex = (videoUnits) => Math.round((videoUnits * toAudio + editMediaTime) / frameUnits);
  const outputFrames = (videoUnits) => Math.round((videoUnits * toAudio) / frameUnits);

  const kept = [];
  const starts = [];
  let previous = -1, usedSpans = 0, outBefore = 0, outVideo = 0;
  for (let j = 0; j < spans.length; j++) {
    const span = spans[j];
    // Cumulative *kept* duration, not the source's end time: after a cut the
    // output is shorter than the original, and using the original end would
    // count the removed span back in.
    outVideo += span.end - span.start;
    const outAfter = outputFrames(outVideo);
    // The frame count is the *cumulative* rounded output position, not the
    // rounding of this span alone. Each splice therefore lands within half an
    // audio frame of the picture, and the error cannot drift upward as cuts are
    // added — the failing alternative was one frame per cut, all in the same
    // direction.
    const wanted = Math.max(0, outAfter - outBefore);
    let i0 = (j === 0 && headKept) ? 0 : sourceIndex(span.start);
    if (i0 < previous) i0 = previous;       // content start may round behind the last kept frame
    const extra = (j === 0 && headKept) ? editFrames : 0;
    let i1 = i0 + wanted + extra;
    if (i1 > samples.length) i1 = samples.length;
    if (i1 > i0) {
      starts.push({ at: span.start, output: outBefore * frameUnits });
      for (let i = i0; i < i1; i++) kept.push(samples[i]);
      previous = i1;
      usedSpans++;
    }
    outBefore = outAfter;
  }
  return { kept, starts, spans: usedSpans, editMediaTime: outEdit };
}

/** Remove a chapter list: it describes the original timeline, not this one. */
function stripChapterList(udta) {
  if (!udta) return null;
  let found = false;
  const parts = [];
  for (const b of boxes(udta, 0, udta.length)) {
    if (b.type === 'chpl') { found = true; continue; }
    parts.push(udta.subarray(b.start, b.end));
  }
  if (!found) return udta;
  const size = parts.reduce((n, p) => n + p.length, 0) + 8;
  const out = new Uint8Array(size);
  new DataView(out.buffer).setUint32(0, size);
  out[4] = 0x75; out[5] = 0x64; out[6] = 0x74; out[7] = 0x61;   // 'udta'
  let at = 8;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

/**
 * Plan a video cut without writing anything.
 *
 * Exported for tests and for callers that want the table before paying for the
 * mux. Units: video timescale for the picture, audio timescale for sound.
 */
export function planVideoCut(demuxed, ranges, opts = {}) {
  if (opts.mode && opts.mode !== 'remove') {
    throw new Error('cutVideo: only remove mode is implemented');
  }
  const video = demuxed.video;
  if (!video) throw new Error('cutVideo: this file has no video track');
  if (video.encrypted) throw new Error('cutVideo: encrypted video cannot be re-muxed');
  if (demuxed.fragmented) throw new Error('cutVideo: fragmented MP4 is not supported');
  if (!demuxed.videoSamples?.length) throw new Error('cutVideo: no video samples found');

  const snap = opts.snap === 'in' ? 'in' : 'out';
  const tv = video.timescale;
  const vs = demuxed.videoSamples;
  const editVideo = video.editMediaTime ?? 0;

  const lastEnd = vs.reduce((n, s) => Math.max(n, s.cts + s.duration), 0);
  const totalUnits = video.displayDurationUs
    ? Math.round((video.displayDurationUs / 1e6) * tv)
    : Math.max(0, lastEnd - editVideo);

  // Display time, not media time: an edit list can put the first visible frame
  // at cts > 0. Keyframes before display zero are pre-roll, not cut points.
  const keys = [...new Set(vs.filter((s) => s.sync).map((s) => s.cts - editVideo))]
    .filter((t) => t >= 0 && t <= totalUnits)
    .sort((a, b) => a - b);

  const requested = normalizeRanges(ranges)
    .map((r) => ({ start: clampNum(r.start, 0, totalUnits / tv), end: clampNum(r.end, 0, totalUnits / tv) }))
    .filter((r) => r.end > r.start);
  const requestedSeconds = requested.reduce((n, r) => n + (r.end - r.start), 0);

  const removed = snapRangesToKeyframes(requested, keys, totalUnits, tv, snap);
  const removedUnits = removed.reduce((n, r) => n + (r.end - r.start), 0);
  const spans = keptSpans(removed, totalUnits);
  if (!spans.length) throw new Error('cutVideo: every frame would be removed — refusing to write an empty picture');

  const picture = cutVideoSamples(vs, editVideo, removed);

  // Audio is cut against the *same* spans, converted into its own media units,
  // including the AAC priming that its edit list trims.
  const audio = demuxed.track;
  const audioEdit = audio?.editMediaTime ?? 0;
  const audioSamples = demuxed.samples;
  let audioCut = { kept: [], spans: 0, editMediaTime: 0 };
  if (audio && audioSamples.length) {
    audioCut = cutAudioForVideo(audioSamples, spans, tv, audio.timescale, audioEdit, spans[0].start === 0);
  }

  const outputSeconds = (totalUnits - removedUnits) / tv;
  const audioMediaUnits = audioCut.kept.reduce((n, s) => n + s.duration, 0);
  const audioSeconds = audio ? (audioMediaUnits - audioCut.editMediaTime) / audio.timescale : 0;

  // How far each splice's sound sits from the picture, measured in seconds.
  // This is bounded by half an audio frame and does not grow with the number of
  // cuts (each boundary is rounded from the original timeline, not the last one).
  let audioBoundaryErrorSeconds = 0;
  if (audio && removed.length) {
    const removedBefore = (units) => removed.reduce((n, r) => n + (r.end <= units ? r.end - r.start : 0), 0);
    for (const st of audioCut.starts) {
      // st.at is in video units; st.output is in audio media units.
      const expected = (st.at - removedBefore(st.at)) / tv;
      audioBoundaryErrorSeconds = Math.max(audioBoundaryErrorSeconds,
        Math.abs(st.output / audio.timescale - expected));
    }
  }

  const movieTimescale = demuxed.movieTimescale || 1000;
  const tracks = [{
    kind: 'video',
    timescale: tv,
    stsdRaw: video.stsdRaw,
    matrix: video.matrix,
    width: video.width,
    height: video.height,
    volume: 0,
    editMediaTime: picture.editMediaTime,
    displayDuration: Math.round(outputSeconds * movieTimescale),
    samples: picture.kept,
  }];
  if (audio && audioCut.kept.length) {
    tracks.push({
      kind: 'audio',
      timescale: audio.timescale,
      stsdRaw: audio.stsdRaw,
      volume: audio.volume ?? 0x0100,
      width: 0,
      height: 0,
      editMediaTime: audioCut.editMediaTime,
      displayDuration: Math.round(audioSeconds * movieTimescale),
      samples: audioCut.kept,
    });
  }

  return {
    tracks,
    movieTimescale,
    info: {
      mode: 'remove',
      video: true,
      snap,
      sourceSeconds: totalUnits / tv,
      outputSeconds,
      removedSeconds: removedUnits / tv,
      requestedSeconds,
      // positive for "out" (removed more than asked), negative for "in"
      snapAdjustSeconds: removedUnits / tv - requestedSeconds,
      frameSeconds: vs[0].duration / tv,
      keyframeSeconds: keys.length > 1 ? (keys[1] - keys[0]) / tv : null,
      keptSamples: picture.kept.length,
      removedSamples: picture.dropped.length,
      videoFramesKept: picture.kept.length,
      videoFramesRemoved: picture.dropped.length,
      audioSamplesKept: audioCut.kept.length,
      audioSamplesRemoved: audioSamples.length - audioCut.kept.length,
      audioSeconds,
      // total-length difference, not the splice offset; a missing audio track
      // is not a sync failure
      avSyncSeconds: audio ? Math.abs(audioSeconds - outputSeconds) : 0,
      audioBoundaryErrorSeconds,
      sampleRate: audio?.sampleRate ?? 0,
      channels: audio?.channels ?? 0,
      codec: video.codec,
      audioCodec: audio?.codec ?? null,
      container: 'mp4',
      outputExtension: 'mp4',
      expandedRanges: removed.map((r) => [r.start / tv, r.end / tv]),
    },
  };
}

/**
 * Cut a video file losslessly.
 *
 * The picture and sound are copied sample-for-sample; only the tables are
 * rebuilt. Requires every cut edge to land on a keyframe, which the `snap`
 * option chooses.
 *
 * @param {Uint8Array} source
 * @param {Array} ranges  seconds to remove
 * @param {{snap?: 'out'|'in', demuxed?: object}} [opts]
 * @returns {{bytes: Uint8Array, info: object}}
 */
export function cutVideo(source, ranges, opts = {}) {
  const demuxed = opts.demuxed ?? demuxMp4(source);
  const plan = planVideoCut(demuxed, ranges, opts);
  const muxed = muxMp4(source, plan.tracks, {
    movieTimescale: plan.movieTimescale,
    udta: stripChapterList(demuxed.udtaRaw),
  });
  if (!muxed.bytes) throw new Error('cutVideo: bytes expected for a byte source');
  return { bytes: muxed.bytes, info: plan.info };
}

/**
 * Cut an MP4 held as a Blob/File without materialising its `mdat`.
 *
 * Only the `moov` box is read. The output is a Blob whose parts are file slices,
 * so a multi-gigabyte episode is assembled by reference: the browser writes it
 * straight to disk instead of holding a second copy in RAM.
 */
export async function cutMp4File(file, ranges, opts = {}) {
  const moov = await readMoovBlob(file);
  const demuxed = demuxMp4(moov.bytes);
  if (!demuxed.video) {
    // Not actually a video after all: fall back to the normal audio path.
    const bytes = new Uint8Array(await file.arrayBuffer());
    return cutAudio(bytes, ranges, { ...opts, demuxed });
  }
  // A sample offset past EOF would silently produce a short, corrupt output
  // when Blob.slice clamps it, so check before assembling.
  if (demuxed.videoSamples.some((s) => s.offset + s.size > file.size) ||
      demuxed.samples.some((s) => s.offset + s.size > file.size)) {
    throw new Error('cutMp4File: a sample offset runs past the end of the file');
  }
  const plan = planVideoCut(demuxed, ranges, opts);
  const muxed = muxMp4(file, plan.tracks, {
    movieTimescale: plan.movieTimescale,
    udta: stripChapterList(demuxed.udtaRaw),
  });
  if (!muxed.parts) throw new Error('cutMp4File: expected file slices');
  return {
    out: new Blob(muxed.parts, { type: 'video/mp4' }),
    info: plan.info,
    size: muxed.size,
  };
}

/** Read just the top-level `moov` box out of a Blob, with its header. */
async function readMoovBlob(file) {
  let pos = 0;
  while (pos + 8 <= file.size) {
    const head = new Uint8Array(await file.slice(pos, Math.min(pos + 16, file.size)).arrayBuffer());
    if (head.length < 8) break;
    const dv = new DataView(head.buffer, head.byteOffset, head.byteLength);
    let size = dv.getUint32(0);
    let header = 8;
    if (size === 1) {
      if (head.length < 16) break;
      size = Number(dv.getBigUint64(8));
      header = 16;
    } else if (size === 0) {
      size = file.size - pos;
    }
    if (size < header || pos + size > file.size) break;
    if (String.fromCharCode(head[4], head[5], head[6], head[7]) === 'moov') {
      return { bytes: new Uint8Array(await file.slice(pos, pos + size).arrayBuffer()) };
    }
    pos += size;
  }
  throw new Error('not an MP4: no moov box found');
}

/**
 * Cut whatever came in: video files keep their picture, everything else takes
 * the existing audio-only path.
 */
export function cutFile(source, ranges, opts = {}) {
  const container = opts.container ?? sniffContainer(source.subarray(0, HEAD_BYTES));
  if (container !== 'mp4') return cutAudio(source, ranges, opts);
  const demuxed = demuxMp4(source);
  if (demuxed.video && !opts.audioOnly) {
    return cutVideo(source, ranges, { ...opts, demuxed });
  }
  return cutAudio(source, ranges, { ...opts, demuxed });
}
