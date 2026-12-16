#!/usr/bin/env node
/**
 * CLI server test: recursive scan, Node analysis, in-place cut with mirrored
 * backup, and the "no upload" surface.
 *
 * SKIPS cleanly when ffmpeg/ffprobe are unavailable.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';

let pass = 0, fail = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? '  — ' + detail : ''}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hash = (buf) => createHash('sha256').update(buf).digest('hex');

console.log('cli server: scan, analyze, cut in place\n');
if (spawnSync('ffmpeg', ['-version']).status !== 0 || spawnSync('ffprobe', ['-version']).status !== 0) {
  console.log('SKIP: ffmpeg/ffprobe not on PATH');
  process.exit(0);
}

const dir = mkdtempSync(join(tmpdir(), 'sleep-filter-cli-'));
const input = join(dir, 'shows');
mkdirSync(join(input, 'Season 1'), { recursive: true });
mkdirSync(join(input, 'audio'), { recursive: true });
const run = (args) => spawnSync('ffmpeg', ['-v', 'error', '-y', ...args], { encoding: 'utf8' });
const make = (args, out) => {
  const r = run([...args, out]);
  if (r.status !== 0) throw new Error(`fixture failed: ${r.stderr}`);
};
const ep1 = join(input, 'Season 1', 'ep1.mkv');
const ep2 = join(input, 'Season 1', 'ep2.mp4');
const song = join(input, 'audio', 'song.flac');
make(['-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=25:duration=8',
  '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=8',
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '25', '-c:a', 'aac', '-b:a', '64k'], ep1);
make(['-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=25:duration=8',
  '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=48000:duration=8',
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '25', '-c:a', 'aac', '-b:a', '64k'], ep2);
make(['-f', 'lavfi', '-i', 'sine=frequency=550:sample_rate=48000:duration=8',
  '-c:a', 'flac'], song);
writeFileSync(join(input, 'Season 1', 'ep1.en.srt'), '1\n00:00:00,000 --> 00:00:01,000\nhello\n');
writeFileSync(join(input, 'cover.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
const originalEp1 = readFileSync(ep1);
const originalEp1Hash = hash(originalEp1);
const srtBefore = hash(readFileSync(join(input, 'Season 1', 'ep1.en.srt')));
const jpgBefore = hash(readFileSync(join(input, 'cover.jpg')));

const cliPath = join(process.cwd(), 'cli.mjs');
const noMode = spawnSync(process.execPath, [cliPath, input], { encoding: 'utf8' });
ok('--analysis is required', noMode.status !== 0 && /--analysis themes\|full is required/.test(noMode.stderr ?? ''),
   (noMode.stderr ?? '').slice(0, 160));
const child = spawn(process.execPath, [cliPath, input,
  '--analysis', 'full', '--no-open', '--port', '0', '--jobs', '2'], {
  stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, TMPDIR: join(dir, 'tmp') },
});
let url = null;
let outBuf = '';
let errBuf = '';
child.stdout.on('data', (d) => {
  outBuf += d.toString();
  if (!url) {
    const m = /open (http:\/\/[^\s]+)/.exec(outBuf);
    if (m) url = m[1];
  }
});
child.stderr.on('data', (d) => { errBuf += d.toString(); });
const cleanup = () => {
  try { child.kill('SIGTERM'); } catch { /* gone */ }
};
try {
  for (let i = 0; i < 100 && !url; i++) await sleep(100);
  ok('server starts and prints a URL', !!url, errBuf.slice(0, 200));
  if (!url) throw new Error('no server URL');
  const cfg = await (await fetch(new URL('api/config', url))).json();
  ok('config advertises CLI mode and a token', cfg.cli === true && typeof cfg.token === 'string');
  const api = (path, opts = {}) => {
    const u = new URL(path, url);
    u.searchParams.set('token', cfg.token);
    return fetch(u, opts);
  };
  ok('API rejects a missing token', (await fetch(new URL('api/state', url))).status === 403);

  let st;
  for (let i = 0; i < 200; i++) {
    st = await (await api('api/state')).json();
    if (st.analysis.ready) break;
    await sleep(100);
  }
  ok('analysis completes in the Node server', st.analysis.ready && st.analysis.done === 3,
     JSON.stringify(st.analysis));
  ok('recursive scan finds media and ignores srt/jpg', st.files.length === 3 &&
     st.files.some((f) => f.id === 'Season 1/ep1.mkv') &&
     st.files.some((f) => f.id === 'audio/song.flac') &&
     !st.files.some((f) => f.id.endsWith('.srt') || f.id.endsWith('.jpg')));
  ok('ffprobe reports video vs audio', st.files.find((f) => f.id === 'Season 1/ep1.mkv').hasVideo === true &&
     st.files.find((f) => f.id === 'audio/song.flac').hasVideo === false);
  const cacheDir = join(st.cache, 'analysis');
  ok('phase-1 analyses are written to the default temp cache',
     st.cache.startsWith(join(dir, 'tmp')) &&
     existsSync(cacheDir) && readdirSync(cacheDir).filter((n) => n.endsWith('.bin')).length === 3);

  const det = await (await api('api/detect', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ themes: true, topN: 5, music: true, strictness: 0 }),
  })).json();
  ok('detect returns the UI shape', Array.isArray(det.assets) && Array.isArray(det.music) &&
     Array.isArray(det.selected));

  const range = await api('api/file?id=Season%201%2Fep1.mkv', { headers: { range: 'bytes=0-3' } });
  const rb = new Uint8Array(await range.arrayBuffer());
  ok('file endpoint serves byte ranges', range.status === 206 && rb.length === 4);
  const clip = await api('api/clip?id=Season%201%2Fep1.mkv&start=1&end=2');
  const cb = new Uint8Array(await clip.arrayBuffer());
  ok('clip endpoint returns WAV', clip.status === 200 && String.fromCharCode(...cb.slice(0, 4)) === 'RIFF');
  ok('no upload endpoint', (await api('api/upload', { method: 'POST', body: 'x' })).status === 404);

  const cut = await api('api/cut', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ snap: 'out', files: [{ id: 'Season 1/ep1.mkv', ranges: [[2, 3]] }] }),
  });
  const jobId = (await cut.json()).id;
  let job;
  for (let i = 0; i < 100; i++) {
    job = await (await api(`api/jobs/${jobId}`)).json();
    if (job.status === 'done') break;
    await sleep(100);
  }
  ok('in-place cut finishes', job.status === 'done' &&
     job.results.some((r) => r.id === 'Season 1/ep1.mkv' && r.status === 'done'));
  const backup = join(dir, 'shows-backup', 'Season 1', 'ep1.mkv');
  ok('original is moved to the mirrored backup', existsSync(backup) && hash(readFileSync(backup)) === originalEp1Hash);
  ok('new file replaces the original at the same path', existsSync(ep1) && hash(readFileSync(ep1)) !== originalEp1Hash);
  ok('cut file decodes', spawnSync('ffmpeg', ['-v', 'error', '-i', ep1, '-f', 'null', '-']).status === 0);
  ok('subtitles and jpgs stay untouched', hash(readFileSync(join(input, 'Season 1', 'ep1.en.srt'))) === srtBefore &&
     hash(readFileSync(join(input, 'cover.jpg'))) === jpgBefore);

  const beforeSecond = hash(readFileSync(ep1));
  const cut2 = await api('api/cut', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ snap: 'out', files: [{ id: 'Season 1/ep1.mkv', ranges: [[1, 2]] }] }),
  });
  const job2 = await (await api(`api/jobs/${(await cut2.json()).id}`)).json();
  ok('a second run refuses to overwrite an earlier backup',
     job2.results.some((r) => r.status === 'error' && /backup already exists/.test(r.error ?? '')) &&
     hash(readFileSync(ep1)) === beforeSecond);

  const audioCut = await api('api/cut', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ snap: 'out', files: [{ id: 'audio/song.flac', ranges: [[2, 3]] }] }),
  });
  const audioJobId = (await audioCut.json()).id;
  let audioJob;
  for (let i = 0; i < 100; i++) {
    audioJob = await (await api(`api/jobs/${audioJobId}`)).json();
    if (audioJob.status === 'done') break;
    await sleep(100);
  }
  ok('audio files are cut in place too', audioJob.status === 'done' &&
     existsSync(join(dir, 'shows-backup', 'audio', 'song.flac')));
} catch (e) {
  ok('cli test completed', false, e.stack ?? String(e));
} finally {
  cleanup();
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
