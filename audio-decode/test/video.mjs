#!/usr/bin/env node
/**
 * Video cutting.
 *
 * The strong claim here is that cutting a video is as lossless as cutting
 * audio: the picture's encoded samples are copied through untouched, and only
 * the sample tables are rebuilt. So this does not stop at "ffprobe says the
 * duration is right" — it decodes both files and compares per-frame hashes,
 * which catches a table that describes the wrong frames even when the file
 * still plays. It also checks the two invariants the muxer can silently break:
 * every kept span starts on a sync sample, and the B-frame composition offsets
 * survive.
 *
 * Fixtures are generated with ffmpeg, so no binary is committed. SKIPS cleanly
 * when ffmpeg is unavailable.
 *
 *   node test/video.mjs
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { demuxMp4 } from '../src/mp4.mjs';
import { cutVideo, cutMp4File, outputExtensionFor } from '../src/cut.mjs';
import { remuxMedia, openMatroska } from '../src/matroska.mjs';

let pass = 0, fail = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? '  — ' + detail : ''}`); }
};

console.log('audio-decode: video cutting\n');

if (spawnSync('ffmpeg', ['-version']).status !== 0 || spawnSync('ffprobe', ['-version']).status !== 0) {
  console.log('SKIP: ffmpeg/ffprobe not on PATH');
  process.exit(0);
}

const dir = mkdtempSync(join(tmpdir(), 'audio-decode-video-'));

/** Make a fixture. Returns its path. */
function make(name, { seconds = 20, rate = 30, gop = 60, bframes = 3, audio = true, size = '320x180' } = {}) {
  const out = join(dir, name);
  const args = ['-v', 'error', '-y',
    '-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=${rate}:duration=${seconds}`];
  if (audio) args.push('-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${seconds}`);
  args.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', String(gop), '-bf', String(bframes));
  if (audio) args.push('-c:a', 'aac', '-b:a', '96k');
  else args.push('-an');
  args.push(out);
  const r = spawnSync('ffmpeg', args, { encoding: 'utf8' });
  if (r.status !== 0) {
    console.log(`SKIP: ffmpeg could not make a fixture — ${(r.stderr ?? '').slice(0, 160)}`);
    process.exit(0);
  }
  return out;
}

const probe = (path) => {
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries',
    'format=duration:stream=codec_type,duration,nb_frames', '-of', 'json', path], { encoding: 'utf8' });
  try { return JSON.parse(r.stdout); } catch { return null; }
};

/** Decoded frame hashes, in presentation order. */
function frameHashes(path) {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', path, '-map', '0:v', '-f', 'framemd5', '-'],
    { encoding: 'utf8', maxBuffer: 64 << 20 });
  return r.stdout.split('\n').filter((l) => l && !l.startsWith('#'))
    .map((l) => l.split(',').pop().trim());
}

const decodesCleanly = (path) => {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', path, '-f', 'null', '-'], { encoding: 'utf8' });
  return r.status === 0 && !r.stderr.trim();
};

const srcPath = make('src.mp4');
const src = new Uint8Array(readFileSync(srcPath));
const srcDemuxed = demuxMp4(src);
console.log('demux (video):');
{
  ok(`video track found (${srcDemuxed.video?.codec})`, srcDemuxed.video?.codec === 'avc1');
  ok(`all ${srcDemuxed.video?.sampleCount} frames are in the table`, srcDemuxed.video.sampleCount === 600);
  ok('keyframes are found (every 2s)', srcDemuxed.video.syncCount === 10);
  ok('composition offsets are present (B-frames)', srcDemuxed.videoSamples.some((s) => s.ctsOffset !== 0));
  ok('sync flags mark the keyframes', srcDemuxed.videoSamples.filter((s) => s.sync).length === 10);
  ok(`display duration is ${srcDemuxed.video.displayDurationUs / 1e6}s`,
     Math.abs(srcDemuxed.video.displayDurationUs / 1e6 - 20) < 0.01);
  ok('output extension follows the picture and container',
     outputExtensionFor(src.subarray(0, 64), { video: true }) === 'mp4' &&
     outputExtensionFor(src.subarray(0, 64), { video: true, name: 'a.mov' }) === 'mov' &&
     outputExtensionFor(src.subarray(0, 64), { video: true, name: 'a.m4v' }) === 'm4v' &&
     outputExtensionFor(src.subarray(0, 64)) === 'm4a');
}

console.log('\ncut (remove, snap out) — the edge moves outward:');
{
  const { bytes, info } = cutVideo(src, [[6.2, 9.1]], { snap: 'out' });
  const path = join(dir, 'out.mp4');
  writeFileSync(path, bytes);

  ok(`expanded to the enclosing keyframes (${JSON.stringify(info.expandedRanges)})`,
     JSON.stringify(info.expandedRanges) === JSON.stringify([[6, 10]]));
  ok(`removed 4s (${info.removedSeconds.toFixed(2)}s) and output is 16s`,
     info.removedSeconds === 4 && info.outputSeconds === 16);
  ok(`snap added ${info.snapAdjustSeconds.toFixed(2)}s`, Math.abs(info.snapAdjustSeconds - 1.1) < 1e-6);
  ok('the kept span starts on a keyframe', info.videoFramesKept === 480);

  const out = demuxMp4(bytes);
  ok(`re-demuxes with a picture (${out.video.sampleCount} frames)`, out.video.sampleCount === 480);
  ok(`keeps ${out.video.syncCount} keyframes`, out.video.syncCount === 8);
  ok('writes a sync sample table', out.videoSamples.some((s) => !s.sync));
  ok('keeps the composition offsets', out.videoSamples.some((s) => s.ctsOffset !== 0));
  ok('keeps the track display size', out.video.width === 320 && out.video.height === 180);

  // Encoded samples must be the source's bytes, in order, with the removed
  // display span absent. Comparing the actual sample bytes is what proves the
  // copy is lossless.
  const keptIndices = srcDemuxed.videoSamples
    .map((s, i) => ({ i, d: s.cts - srcDemuxed.video.editMediaTime }))
    .filter(({ d }) => !(d < 10 * 15360 && d + 512 > 6 * 15360))
    .map(({ i }) => i);
  let same = keptIndices.length === out.videoSamples.length;
  for (let i = 0; same && i < keptIndices.length; i++) {
    const a = src.subarray(srcDemuxed.videoSamples[keptIndices[i]].offset,
      srcDemuxed.videoSamples[keptIndices[i]].offset + srcDemuxed.videoSamples[keptIndices[i]].size);
    const b = bytes.subarray(out.videoSamples[i].offset, out.videoSamples[i].offset + out.videoSamples[i].size);
    same = a.length === b.length && a.every((v, j) => v === b[j]);
  }
  ok('encoded picture samples are byte-identical', same);

  const p = probe(path);
  const v = p?.streams?.find((s) => s.codec_type === 'video');
  const a = p?.streams?.find((s) => s.codec_type === 'audio');
  ok(`ffprobe agrees on 16s (${v?.duration}s)`, Math.abs(Number(v?.duration) - 16) < 0.05);
  ok(`audio lasts within one frame of the picture (${a?.duration}s)`,
     Math.abs(Number(a?.duration) - 16) <= 0.022);
  ok(`the splice is within half an audio frame (${(info.audioBoundaryErrorSeconds * 1000).toFixed(1)}ms)`,
     info.audioBoundaryErrorSeconds <= 0.011);
  ok('decodes without an error', decodesCleanly(path));

  const hashes = frameHashes(path);
  const srcHashes = frameHashes(srcPath);
  ok(`decoded frames are the untouched source frames (${hashes.length})`,
     hashes.length === 480 &&
     hashes.every((h, i) => h === (i < 180 ? srcHashes[i] : srcHashes[i + 120])));
}

console.log('\ncut (remove, snap in) — the edge moves inward:');
{
  const { bytes, info } = cutVideo(src, [[5.2, 9.1]], { snap: 'in' });
  ok(`expanded to the keyframes inside the span (${JSON.stringify(info.expandedRanges)})`,
     JSON.stringify(info.expandedRanges) === JSON.stringify([[6, 8]]));
  ok(`removed 2s, output 18s (${info.outputSeconds})`, info.removedSeconds === 2 && info.outputSeconds === 18);
  ok(`snap took away ${info.snapAdjustSeconds.toFixed(2)}s`, Math.abs(info.snapAdjustSeconds + 1.9) < 1e-6);
  ok('no cut at all when no keyframe lies inside the music', (() => {
    const r = cutVideo(src, [[3.3, 4.9]], { snap: 'in' });
    return r.info.removedSeconds === 0 && r.info.outputSeconds === 20;
  })());
  const out = demuxMp4(bytes);
  ok('every kept span starts on a sync sample',
     out.videoSamples.filter((s) => s.sync).length === 9);
}

console.log('\nmultiple cuts:');
{
  const ranges = [[2.2, 4.1], [7.3, 8.1], [12.4, 15.2]];
  const { bytes, info } = cutVideo(src, ranges, { snap: 'out' });
  const out = demuxMp4(bytes);
  const path = join(dir, 'multi.mp4');
  writeFileSync(path, bytes);
  // The middle cue expands into the previous cut's GOP, so it merges: two
  // removed spans, not three.
  ok(`three cuts expand and merge (${JSON.stringify(info.expandedRanges)})`,
     JSON.stringify(info.expandedRanges) === JSON.stringify([[2, 10], [12, 16]]));
  ok(`output is ${info.outputSeconds}s`, info.outputSeconds === 8);
  ok('every splice is bounded by half an audio frame',
     info.audioBoundaryErrorSeconds <= 0.011, `${(info.audioBoundaryErrorSeconds * 1000).toFixed(1)}ms`);
  ok('AV length difference is within one audio frame', info.avSyncSeconds <= 0.022);
  ok(`output has ${out.video.sampleCount} frames`, out.video.sampleCount === 240);
  ok('every kept span begins on a sync sample',
     [0, 60, 120].every((i) => out.videoSamples[i]?.sync));
  ok('decodes without an error', decodesCleanly(path));

  // The same per-frame check as the single cut, across three splices at once:
  // this is what catches a table that re-times only the first join correctly.
  const hashes = frameHashes(path);
  const srcHashes = frameHashes(srcPath);
  const expected = [
    ...srcHashes.slice(0, 60), ...srcHashes.slice(300, 360),
    ...srcHashes.slice(480, 600),
  ];
  ok(`all ${hashes.length} kept frames are the source's own`, hashes.length === 240 &&
     hashes.every((h, i) => h === expected[i]));
}

console.log('\nall-intra video (every frame a keyframe):');
{
  const intraPath = make('intra.mp4', { seconds: 8, gop: 1 });
  const intra = new Uint8Array(readFileSync(intraPath));
  const d = demuxMp4(intra);
  ok('every sample is a sync sample', d.video.syncCount === d.video.sampleCount);
  const { bytes, info } = cutVideo(intra, [[3.3, 5.2]], { snap: 'out' });
  const removedFrames = info.removedSamples;
  ok(`cut lands on frames, so removal is within a frame (${removedFrames} frames)`,
     Math.abs(info.removedSeconds - 1.9) <= info.frameSeconds + 1e-6);
  ok('output re-demuxes', demuxMp4(bytes).video.sampleCount === d.video.sampleCount - removedFrames);
  const path = join(dir, 'intra-cut.mp4');
  writeFileSync(path, bytes);
  ok('decodes without an error', decodesCleanly(path));
}

console.log('\na video file cut from a Blob is assembled by reference:');
{
  // Blob, not File: Node 18 has Blob globally but not File, and cutMp4File
  // needs only slice().
  const file = new Blob([src], { type: 'video/mp4' });
  const { out, info } = await cutMp4File(file, [[6.2, 9.1]], { snap: 'out' });
  const direct = cutVideo(src, [[6.2, 9.1]], { snap: 'out' });
  const fromBlob = new Uint8Array(await out.arrayBuffer());
  ok(`the Blob path produces the same bytes (${out.size} bytes)`, out.size === direct.bytes.length &&
     fromBlob.every((v, i) => v === direct.bytes[i]));
  ok('and the same answer', info.outputSeconds === 16 && info.videoFramesKept === 480);
}

console.log('\na seek-trimmed file carries pre-roll before its first visible keyframe:');
{
  const seekPath = join(dir, 'seek.mp4');
  const r = spawnSync('ffmpeg', ['-v', 'error', '-ss', '5', '-i', srcPath, '-c', 'copy', '-y', seekPath], { encoding: 'utf8' });
  if (r.status !== 0) {
    console.log('  SKIP: this ffmpeg could not stream-copy a trimmed file');
  } else {
    const seek = new Uint8Array(readFileSync(seekPath));
    const d = demuxMp4(seek);
    ok(`the edit list trims a ${((d.video.displayDurationUs ?? 0) / 1e6).toFixed(1)}s window`,
       d.video.editMediaTime > 0 && (d.video.displayDurationUs / 1e6) > 5);
    ok('the table keeps frames before display zero', d.videoSamples.some(
      (s) => s.cts - d.video.editMediaTime < 0));
    const cutPath = join(dir, 'seek-cut.mp4');
    const cut = cutVideo(seek, [[1, 2]], { snap: 'out' });
    writeFileSync(cutPath, cut.bytes);
    ok(`cutting the trimmed file works (${cut.info.outputSeconds}s)`,
       Math.abs(cut.info.outputSeconds - (d.video.displayDurationUs / 1e6 - 2)) < 0.01);
    ok('decodes without an error', decodesCleanly(cutPath));
    const before = frameHashes(seekPath);
    const after = frameHashes(cutPath);
    ok(`its visible frames survive (${after.length} of ${before.length})`,
       after.length === before.length - 60 &&
       after.every((h, i) => h === (i < 30 ? before[i] : before[i + 60])));
  }
}

console.log('\nvideo-only input:');
{
  const onlyPath = make('vonly.mp4', { seconds: 8, audio: false });
  const only = new Uint8Array(readFileSync(onlyPath));
  const { bytes, info } = cutVideo(only, [[2, 4]], { snap: 'out' });
  ok('a picture without sound still cuts', info.outputSeconds === 6 && info.avSyncSeconds === 0);
  ok('and re-demuxes with no audio track', demuxMp4(bytes).track === null);
}

console.log('\nsame-format MKV round-trip (MKV -> MP4 -> cut -> MKV):');
{
  const mkvPath = join(dir, 'src.mkv');
  const mk = spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', srcPath, '-c', 'copy', mkvPath], { encoding: 'utf8' });
  if (mk.status !== 0) {
    console.log(`  SKIP: ffmpeg could not remux an MKV fixture — ${(mk.stderr ?? '').slice(0, 120)}`);
  } else {
    const mkvBlob = new Blob([readFileSync(mkvPath)], { type: 'video/x-matroska' });
    const opened = await openMatroska(mkvBlob);
    ok('Matroska reports its video track', opened.hasVideo === true);
    const mp4 = await remuxMedia(mkvBlob, 'mp4');
    const mp4Bytes = new Uint8Array(await mp4.arrayBuffer());
    const d = demuxMp4(mp4Bytes);
    ok(`MKV remuxes to MP4 without re-encoding (${d.video?.sampleCount} frames)`, d.video?.sampleCount === 600);
    const cut = await cutMp4File(mp4, [[6.2, 9.1]], { snap: 'out' });
    ok('the remuxed MP4 cuts normally',
       Math.abs(cut.info.outputSeconds - 16) < 0.01 && cut.info.videoFramesKept === 480);
    const back = await remuxMedia(cut.out, 'mkv');
    const backPath = join(dir, 'roundtrip.mkv');
    writeFileSync(backPath, new Uint8Array(await back.arrayBuffer()));
    ok('the result is Matroska again', back.type === 'video/x-matroska');
    ok('and decodes without an error', decodesCleanly(backPath));
    const hashes = frameHashes(backPath);
    const srcHashes = frameHashes(srcPath);
    ok(`the MKV round-trip keeps the source frames (${hashes.length})`, hashes.length === 480 &&
       hashes.every((h, i) => h === (i < 180 ? srcHashes[i] : srcHashes[i + 120])));
  }
}

console.log('\nMOV keeps QuickTime on the way out:');
{
  const movPath = join(dir, 'src.mov');
  const mk = spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', srcPath, '-c', 'copy', '-f', 'mov', movPath], { encoding: 'utf8' });
  if (mk.status !== 0) {
    console.log(`  SKIP: ffmpeg could not make a MOV fixture — ${(mk.stderr ?? '').slice(0, 120)}`);
  } else {
    const mov = new Blob([readFileSync(movPath)], { type: 'video/quicktime' });
    const cut = await cutMp4File(mov, [[6.2, 9.1]], { snap: 'out' });
    const back = await remuxMedia(cut.out, 'mov');
    const backPath = join(dir, 'roundtrip.mov');
    writeFileSync(backPath, new Uint8Array(await back.arrayBuffer()));
    ok('MOV is cut as MP4 and remuxed back to QuickTime', back.type === 'video/quicktime');
    ok('and decodes without an error', decodesCleanly(backPath));
  }
}

console.log('\nWebM round-trip (WebM -> MP4 -> cut -> WebM):');
{
  const webmPath = join(dir, 'vp9.webm');
  const mk = spawnSync('ffmpeg', ['-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=25:duration=8',
    '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=48000:duration=8',
    '-c:v', 'libvpx-vp9', '-b:v', '250k', '-g', '25', '-c:a', 'libopus', '-b:a', '48k',
    webmPath], { encoding: 'utf8' });
  if (mk.status !== 0) {
    console.log(`  SKIP: ffmpeg could not make a VP9/Opus fixture — ${(mk.stderr ?? '').slice(0, 120)}`);
  } else {
    const webm = new Blob([readFileSync(webmPath)], { type: 'video/webm' });
    const mp4 = await remuxMedia(webm, 'mp4');
    const cut = await cutMp4File(mp4, [[2, 3]], { snap: 'out' });
    const back = await remuxMedia(cut.out, 'webm');
    const backPath = join(dir, 'roundtrip.webm');
    writeFileSync(backPath, new Uint8Array(await back.arrayBuffer()));
    ok('WebM remuxes to MP4 and back (VP9/Opus)',
       back.type === 'video/webm' && Math.abs(cut.info.outputSeconds - 7) < 0.01);
    ok('and decodes without an error', decodesCleanly(backPath));
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
