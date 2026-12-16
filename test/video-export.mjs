#!/usr/bin/env node
/**
 * Same-format video export through the pipeline.
 *
 * This is the end-to-end check for the page's export path: MKV/WebM/MOV/MP4
 * input goes through `renderCutFile` and comes back in the same container
 * format, decoded and clean. Fixtures are generated with ffmpeg; SKIPS cleanly
 * when ffmpeg/ffprobe are unavailable.
 *
 *   node test/video-export.mjs
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { renderCutFile } from '../pipeline.mjs';

let pass = 0, fail = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? '  — ' + detail : ''}`); }
};

console.log('video export: same container in and out\n');

if (spawnSync('ffmpeg', ['-version']).status !== 0 || spawnSync('ffprobe', ['-version']).status !== 0) {
  console.log('SKIP: ffmpeg/ffprobe not on PATH');
  process.exit(0);
}

const dir = mkdtempSync(join(tmpdir(), 'video-export-'));
const run = (args) => spawnSync('ffmpeg', args, { encoding: 'utf8' });
const probeDuration = (path) => {
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration',
    '-of', 'default=nw=1:nk=1', path], { encoding: 'utf8' });
  return parseFloat(r.stdout);
};
const decodes = (path) => {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', path, '-f', 'null', '-'], { encoding: 'utf8' });
  return r.status === 0 && !r.stderr.trim();
};

const mp4Path = join(dir, 'base.mp4');
const made = run(['-v', 'error', '-y',
  '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=25:duration=8',
  '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=8',
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '25', '-c:a', 'aac', '-b:a', '64k',
  mp4Path]);
if (made.status !== 0) {
  console.log(`SKIP: ffmpeg could not make a fixture — ${(made.stderr ?? '').slice(0, 160)}`);
  process.exit(0);
}

const caseCheck = async (name, sourcePath, type, outputFormat, expectedDuration, expectedMime) => {
  const { out, info } = await renderCutFile(
    new Blob([readFileSync(sourcePath)], { type }),
    [[2, 3]],
    { mode: 'remove', snap: 'out', video: true, outputFormat },
  );
  const path = join(dir, `cut.${outputFormat}`);
  writeFileSync(path, new Uint8Array(await out.arrayBuffer()));
  ok(`${name}: output type is ${expectedMime}`, out.type === expectedMime, out.type);
  ok(`${name}: info says ${outputFormat}`,
     (outputFormat === 'mkv' ? info.container === 'matroska' : info.container === outputFormat) &&
     info.outputExtension === outputFormat,
     `${info.container}/${info.outputExtension}`);
  ok(`${name}: duration is ${expectedDuration}s`, Math.abs(probeDuration(path) - expectedDuration) < 0.05,
     String(probeDuration(path)));
  ok(`${name}: decodes without an error`, decodes(path));
  return path;
};

console.log('MP4:');
await caseCheck('MP4', mp4Path, 'video/mp4', 'mp4', 7, 'video/mp4');

console.log('\nMOV:');
{
  const movPath = join(dir, 'base.mov');
  const mk = run(['-v', 'error', '-y', '-i', mp4Path, '-c', 'copy', '-f', 'mov', movPath]);
  if (mk.status !== 0) console.log('  SKIP: ffmpeg could not make a MOV fixture');
  else await caseCheck('MOV', movPath, 'video/quicktime', 'mov', 7, 'video/quicktime');
}

console.log('\nMKV:');
{
  const mkvPath = join(dir, 'base.mkv');
  const mk = run(['-v', 'error', '-y', '-i', mp4Path, '-c', 'copy', mkvPath]);
  if (mk.status !== 0) console.log('  SKIP: ffmpeg could not make an MKV fixture');
  else await caseCheck('MKV', mkvPath, 'video/x-matroska', 'mkv', 7, 'video/x-matroska');
}

console.log('\nWebM:');
{
  const webmPath = join(dir, 'base.webm');
  const mk = run(['-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=25:duration=8',
    '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=48000:duration=8',
    '-c:v', 'libvpx-vp9', '-b:v', '200k', '-g', '25', '-c:a', 'libopus', '-b:a', '48k',
    webmPath]);
  if (mk.status !== 0) console.log('  SKIP: ffmpeg could not make a WebM fixture');
  else await caseCheck('WebM', webmPath, 'video/webm', 'webm', 7, 'video/webm');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
