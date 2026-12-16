#!/usr/bin/env node
/**
 * Local CLI: serve the sleep-filter page for a directory of media, with the
 * analysis, detection, previews and cutting done by this Node process.
 *
 * The browser only renders the interface; Node owns the pipeline. Analysis
 * needs ffmpeg/ffprobe on PATH (audio-decode's ffmpeg backend), because the
 * analysis code itself is environment-neutral and the page is no longer required
 * to have WebCodecs.
 *
 *   node cli.mjs <dir> --analysis themes|full [--backup DIR] [--cache DIR]
 *                     [--no-cache] [--jobs N] [--port N] [--host HOST] [--no-open]
 *
 * Files are replaced in place. Before a file is replaced, the original moves to
 * a mirrored backup tree under <dir>-backup (default), and the new file is
 * written to a temp path in the same directory and renamed onto the original.
 * JPGs, subtitles and every other file stay untouched.
 */

import { createServer } from 'node:http';
import { Worker } from 'node:worker_threads';
import { spawnSync, spawn } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { existsSync, readdirSync, openSync, readSync, closeSync, statSync } from 'node:fs';
import {
  readFile, writeFile, rename, unlink, mkdir, stat, chmod,
} from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { join, dirname, basename, extname, resolve, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as os from 'node:os';
import v8 from 'node:v8';

import {
  discoverAssets, libraryFor, musicRangesFor, foregroundMusicExemplar, encodeWav,
} from './pipeline.mjs';
import { decodeWithFfmpeg } from './audio-decode/src/ffmpeg.node.mjs';
import { sniffContainer } from './audio-decode/src/container.mjs';
import { discoverParallel } from './cli-discovery.mjs';

// Node's default V8 heap is ~4 GB; a season's analyses are larger than that
// (the fingerprints alone are tens of MB per episode), so the default worker
// count is not the only thing that needs to grow with a larger corpus. Raise the
// heap when the machine budget allows it by re-execing once with the flag.
const desiredHeapMb = Math.max(4096, Math.floor((os.totalmem() / (1024 * 1024)) * 0.4));
if (!process.env.SLEEP_FILTER_HEAP &&
    desiredHeapMb > (v8.getHeapStatistics().heap_size_limit / (1024 * 1024)) + 512) {
  const child = spawn(process.execPath, [`--max-old-space-size=${desiredHeapMb}`, ...process.argv.slice(1)], {
    stdio: 'inherit',
    env: { ...process.env, SLEEP_FILTER_HEAP: '1' },
  });
  const forward = (sig) => { try { child.kill(sig); } catch { /* already gone */ } };
  process.on('SIGINT', () => forward('SIGINT'));
  process.on('SIGTERM', () => forward('SIGTERM'));
  const code = await new Promise((resolve) => {
    child.on('exit', (c, sig) => resolve(c ?? (sig ? 1 : 0)));
    child.on('error', () => resolve(1));
  });
  process.exit(code);
}

const ROOT = dirname(fileURLToPath(import.meta.url));
const VIDEO_EXT = new Set(['.mp4', '.m4v', '.mov', '.mkv', '.webm']);
const AUDIO_EXT = new Set(['.m4a', '.flac', '.mp3', '.wav', '.aiff', '.aif']);
const MEDIA_EXT = new Set([...VIDEO_EXT, ...AUDIO_EXT]);
const SUPPORTED_CONTAINERS = new Set(['mp4', 'matroska', 'webm', 'flac', 'mp3', 'wav', 'aiff']);
const STATIC_FILES = new Set([
  'index.html', 'main.js', 'pipeline.mjs', 'worker.mjs', 'style.css',
  'favicon.svg', 'favicon-32.png', 'apple-touch-icon.png',
]);
// Bump this when the analysis output shape or feature computation changes:
// cached phase-1 files are keyed by this plus the source file's identity.
const CACHE_VERSION = 'analysis-v2';
// Bump when grouping/discovery semantics change; analysis caches stay valid.
const DISCOVERY_VERSION = 'grouped-v1';

const args = process.argv.slice(2);
const flag = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : def;
};
const has = (name) => args.includes(`--${name}`);
const inputArg = args.find((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')));

if (!inputArg || has('help')) {
  console.error(`usage: node cli.mjs <dir> --analysis themes|full [--backup DIR] [--cache DIR] [--no-cache] [--jobs N] [--port N] [--host HOST] [--no-open]`);
  process.exit(has('help') ? 0 : 1);
}
const analysisMode = flag('analysis', null);
if (analysisMode !== 'themes' && analysisMode !== 'full') {
  console.error(`--analysis themes|full is required (got ${analysisMode ?? 'nothing'})`);
  console.error('  themes: decode + chroma + fingerprints only; general music is disabled');
  console.error('  full:   also computes features, CFA, dialog and general music');
  process.exit(1);
}

const inputRoot = resolve(inputArg);
if (!existsSync(inputRoot) || !statSync(inputRoot).isDirectory()) {
  console.error(`no such directory: ${inputArg}`);
  process.exit(1);
}
const backupRoot = resolve(flag('backup', join(dirname(inputRoot), `${basename(inputRoot)}-backup`)));
if (backupRoot === inputRoot) {
  console.error('the backup directory must be different from the input directory');
  process.exit(1);
}
const useCache = !has('no-cache');
// The default cache is ephemeral: a directory under the OS temp dir, keyed by
// the input path so two runs don't share it. A container is normally recreated
// with an empty /tmp, so caches don't accumulate on the media volume. Pass
// --cache DIR if a persistent cache is wanted.
const defaultCacheRoot = join(os.tmpdir(), 'sleep-filter-cache',
  createHash('sha256').update(inputRoot).digest('hex').slice(0, 16));
const cacheRoot = useCache
  ? resolve(flag('cache', defaultCacheRoot))
  : null;
if (cacheRoot === inputRoot) {
  console.error('the cache directory must be different from the input directory');
  process.exit(1);
}
// Same shape as the browser's workerLimit: bound by available CPUs and by a
// fraction of RAM, because a job holds the source plus decoded/remux buffers.
// Node can only see total RAM, not the live set, so the 40%/500MB budget is
// deliberately conservative. It is only the default; --jobs overrides it.
const PER_JOB_MB = 500;
function defaultJobs() {
  const cores = typeof os.availableParallelism === 'function'
    ? os.availableParallelism()
    : os.cpus().length;
  const gb = os.totalmem() / (1024 ** 3);
  const byMemory = Math.max(1, Math.floor((gb * 1024 * 0.4) / PER_JOB_MB));
  return Math.max(1, Math.min(cores, byMemory));
}
const jobsArg = flag('jobs', null);
const jobs = jobsArg == null ? defaultJobs() : Math.max(1, Number(jobsArg) || 1);
const host = flag('host', '127.0.0.1');
const port = Number(flag('port', 0)) || 0;
const openBrowser = !has('no-open');

for (const bin of ['ffmpeg', 'ffprobe']) {
  const r = spawnSync(bin, ['-version'], { stdio: 'ignore' });
  if (r.status !== 0) {
    console.error(`missing ${bin}: install it on PATH (the CLI uses the system ffmpeg backend for analysis)`);
    process.exit(1);
  }
}

/* ------------------------------------------------------------- scan -- */

function scanMedia(root, backup, cache) {
  const out = [];
  const backupReal = resolve(backup);
  const cacheReal = cache ? resolve(cache) : null;
  const walk = (dir) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const abs = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (resolve(abs) === backupReal || (cacheReal && resolve(abs) === cacheReal)) continue;
        walk(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = extname(entry.name).toLowerCase();
      if (!MEDIA_EXT.has(ext)) continue;
      if (entry.name.includes('.sleep-filter-')) continue;
      let head;
      try {
        const fd = openSync(abs, 'r');
        const buf = Buffer.alloc(64);
        readSync(fd, buf, 0, 64, 0);
        closeSync(fd);
        head = new Uint8Array(buf);
      } catch { continue; }
      const container = sniffContainer(head);
      if (!SUPPORTED_CONTAINERS.has(container)) continue;
      const rel = relative(root, abs).split(sep).join('/');
      const st = statSync(abs);
      out.push({
        id: rel, rel, name: entry.name, abs, ext, container,
        size: st.size, mtimeMs: st.mtimeMs,
        hasVideo: null, duration: null, kind: VIDEO_EXT.has(ext) ? 'video' : 'audio',
        status: 'queued', progress: 0, error: null,
      });
    }
  };
  walk(root);
  return out;
}

const files = scanMedia(inputRoot, backupRoot, cacheRoot);
if (!files.length) {
  console.error(`no supported media files in ${inputRoot}`);
  process.exit(1);
}
const byId = new Map(files.map((f) => [f.id, f]));
const grouped = groupItems(files).length > 1;
const analyses = new Map();
let doneCount = 0;
let discoveryCache = null;
let discoveryPromise = null;

// Group by the first relative path component (Season 1, Season 2, ...) only
// when at least two groups have enough episodes to be worth discovering
// separately. A flat single-season directory and a movie library with one file
// per folder both fall back to normal whole-input discovery.
function groupItems(items) {
  const by = new Map();
  for (const item of items) {
    const slash = item.id.indexOf('/');
    const name = slash > 0 ? item.id.slice(0, slash) : '';
    if (!by.has(name)) by.set(name, []);
    by.get(name).push(item);
  }
  const groups = [...by.entries()].map(([name, groupItems]) => ({ name: name || '(top level)', groupItems }));
  if (groups.length < 2 || groups.filter((g) => g.groupItems.length >= 2).length < 2) {
    return [{ name: null, groupItems: items }];
  }
  groups.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  return groups;
}

/* --------------------------------------------------------------- cache -- */

function analysisCacheKey(f) {
  return createHash('sha256')
    .update(JSON.stringify({
      v: CACHE_VERSION, mode: analysisMode, id: f.id, size: f.size, mtimeMs: f.mtimeMs,
    }))
    .digest('hex');
}
function analysisCachePath(f) {
  return join(cacheRoot, 'analysis', `${analysisCacheKey(f)}.bin`);
}
async function readAnalysisCache(f) {
  if (!useCache) return null;
  try {
    const entry = v8.deserialize(await readFile(analysisCachePath(f)));
    if (entry?.v !== CACHE_VERSION || entry.mode !== analysisMode || entry.id !== f.id ||
        entry.size !== f.size || entry.mtimeMs !== f.mtimeMs || !entry.analysis) return null;
    return entry.analysis;
  } catch { return null; }
}
async function writeAnalysisCache(f, analysis) {
  if (!useCache) return;
  try {
    const path = analysisCachePath(f);
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    await writeFile(tmp, v8.serialize({
      v: CACHE_VERSION, mode: analysisMode, id: f.id, size: f.size, mtimeMs: f.mtimeMs, analysis,
    }));
    await rename(tmp, path);
  } catch (e) {
    console.error(`cache write failed for ${f.id}: ${e.message}`);
  }
}

function corpusCacheKey(list) {
  const h = createHash('sha256');
  for (const f of list) h.update(`${f.id}\0${f.size}\0${f.mtimeMs}\0`);
  h.update(CACHE_VERSION);
  h.update(analysisMode);
  h.update(DISCOVERY_VERSION);
  return h.digest('hex');
}
async function readAssetsCache(key) {
  if (!useCache) return null;
  try {
    const entry = JSON.parse(await readFile(join(cacheRoot, 'assets', `${key}.json`), 'utf8'));
    if (entry?.v !== CACHE_VERSION || entry.dv !== DISCOVERY_VERSION ||
        entry.mode !== analysisMode || entry.key !== key || !Array.isArray(entry.assets)) return null;
    return entry.assets;
  } catch { return null; }
}
async function writeAssetsCache(key, assets) {
  if (!useCache) return;
  try {
    const dir = join(cacheRoot, 'assets');
    await mkdir(dir, { recursive: true });
    const path = join(dir, `${key}.json`);
    const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    await writeFile(tmp, JSON.stringify({ v: CACHE_VERSION, dv: DISCOVERY_VERSION, mode: analysisMode, key, assets }));
    await rename(tmp, path);
  } catch (e) {
    console.error(`assets cache write failed: ${e.message}`);
  }
}

/* --------------------------------------------------------- worker pool -- */

class Pool {
  constructor(size) {
    this.size = size;
    this.workers = [];
    this.idle = [];
    this.queue = [];
    this.pending = new Map();
    this.nextId = 1;
  }

  _make() {
    const w = new Worker(new URL('./cli-worker.mjs', import.meta.url), { type: 'module' });
    w.on('message', (m) => this._message(w, m));
    w.on('error', (e) => this._failed(w, e));
    w.on('exit', (code) => {
      if (code !== 0) this._failed(w, new Error(`worker exited ${code}`));
    });
    this.workers.push(w);
    return w;
  }

  _failed(w, err) {
    const idx = this.workers.indexOf(w);
    if (idx >= 0) this.workers.splice(idx, 1);
    const idle = this.idle.indexOf(w);
    if (idle >= 0) this.idle.splice(idle, 1);
    const current = [...this.pending.values()].find((p) => p.worker === w);
    if (current) {
      this.pending.delete(current.id);
      current.reject(err);
    }
    try { w.terminate(); } catch { /* already gone */ }
    this._pump();
  }

  submit(task, hooks = {}) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.queue.push({ id, task, resolve, reject, hooks });
      this._pump();
    });
  }

  _pump() {
    while (this.queue.length) {
      let w = this.idle.pop();
      if (!w && this.workers.length < this.size) w = this._make();
      if (!w) break;
      const job = this.queue.shift();
      this.pending.set(job.id, { id: job.id, worker: w, resolve: job.resolve, reject: job.reject, hooks: job.hooks });
      job.hooks.onStart?.();
      w.postMessage({ ...job.task, id: job.id });
    }
  }

  _message(w, m) {
    const p = this.pending.get(m.id);
    if (!p) return;
    if (m.type === 'progress') {
      p.hooks.onProgress?.(m.progress);
      return;
    }
    this.pending.delete(m.id);
    if (m.type === 'error') p.reject(new Error(m.message));
    else p.resolve(m);
    this.idle.push(w);
    this._pump();
  }
}

const pool = new Pool(jobs);

/* --------------------------------------------------------- analysis -- */

function applyCachedAnalysis(f, a) {
  f.status = 'done';
  f.progress = 1;
  f.hasVideo = a?.info?.hasVideo ?? null;
  f.duration = a?.info?.duration ?? null;
  f.kind = f.hasVideo ? 'video' : 'audio';
  analyses.set(f.id, a);
  doneCount++;
  maybeStartDiscovery();
}

async function startAnalysis() {
  for (const f of files) {
    const cached = await readAnalysisCache(f);
    if (cached) {
      applyCachedAnalysis(f, cached);
      continue;
    }
    pool.submit({ type: 'analyze', path: f.abs, fileId: f.id, analysis: analysisMode }, {
      onStart: () => { f.status = 'running'; },
      onProgress: (p) => { f.progress = Math.max(0, Math.min(1, p ?? 0)); },
    }).then(async (m) => {
      const a = m.analysis;
      applyCachedAnalysis(f, a);
      await writeAnalysisCache(f, a);
    }).catch((err) => {
      f.status = 'error';
      f.progress = 1;
      f.error = err?.message ?? String(err);
      doneCount++;
      maybeStartDiscovery();
    });
  }
}
startAnalysis().catch((e) => console.error(`analysis startup failed: ${e.message}`));

function maybeStartDiscovery() {
  if (doneCount !== files.length || discoveryPromise || discoveryCache) return;
  ensureDiscovery().catch((e) => console.error(`background discovery failed: ${e.message}`));
}

async function buildDiscovery() {
  const list = files.map((f) => analyses.get(f.id)).filter(Boolean);
  const key = corpusCacheKey(list);
  if (useCache) {
    const cached = await readAssetsCache(key);
    if (cached) return { library: libraryFor(list), assets: cached };
  }
  if (list.length < 2) return { library: libraryFor(list), assets: [] };

  const groups = groupItems(list);
  const allAssets = [];
  for (const group of groups) {
    if (group.groupItems.length < 2) continue;
    let discovery;
    try {
      discovery = await discoverParallel(group.groupItems, { jobs });
    } catch (e) {
      // Workers are an optimization; a failed worker must not break detection.
      console.error(`parallel discovery failed for ${group.name ?? 'input'}, falling back to sequential: ${e.message}`);
      discovery = discoverAssets(group.groupItems, {}).discovery;
    }
    const groupAssets = libraryFor(group.groupItems).refine(discovery.candidates);
    if (group.name) for (const asset of groupAssets) asset.group = group.name;
    allAssets.push(...groupAssets);
  }

  if (!allAssets.length) {
    const res = discoverAssets(list, {});
    await writeAssetsCache(key, res.assets);
    return res;
  }
  await writeAssetsCache(key, allAssets);
  return { library: libraryFor(list), assets: allAssets };
}

function ensureDiscovery() {
  if (discoveryCache) return Promise.resolve(discoveryCache);
  if (!discoveryPromise) {
    discoveryPromise = buildDiscovery()
      .then((v) => { discoveryCache = v; return v; })
      .catch((e) => { discoveryPromise = null; throw e; });
  }
  return discoveryPromise;
}

function topAssets(assets, topN) {
  if (!grouped) return assets.slice(0, topN);
  const counts = new Map();
  const out = [];
  for (const asset of assets) {
    const key = asset.group ?? '';
    const n = counts.get(key) ?? 0;
    if (n >= topN) continue;
    counts.set(key, n + 1);
    out.push(asset);
  }
  return out;
}

function themeRangesFrom(shown, selected) {
  const out = new Map();
  for (const i of selected) {
    const asset = shown[i];
    if (!asset) continue;
    for (const e of asset.episodes ?? []) {
      if (e.present === false || e.start == null) continue;
      if (!out.has(e.id)) out.set(e.id, []);
      out.get(e.id).push([e.start, e.end]);
    }
  }
  return out;
}

async function detect(opts = {}) {
  const { library, assets } = await ensureDiscovery();
  const themes = analysisMode === 'themes' ? true : opts.themes !== false;
  const topN = Math.max(1, Math.min(20, Number(opts.topN) || 5));
  const musicOn = analysisMode === 'full' && opts.music !== false;
  const strictness = Math.max(0, Math.min(1, Number(opts.strictness) || 0));
  const shown = themes ? topAssets(assets, topN) : [];
  const selected = Array.isArray(opts.selected)
    ? new Set(opts.selected.map(Number).filter((i) => Number.isInteger(i) && i >= 0 && i < shown.length))
    : new Set(shown.map((_, i) => i));
  const picked = [...selected].map((i) => shown[i]).filter(Boolean);
  const clips = picked.length ? picked : assets.slice(0, 3);
  const themeRanges = themeRangesFrom(shown, selected);
  const list = files.map((f) => analyses.get(f.id)).filter(Boolean);
  let music = [];
  let musicSeed = clips.length ? 'clips' : 'foreground';
  if (musicOn) {
    const exemplar = clips.length ? clips : foregroundMusicExemplar(list);
    if (exemplar.length) {
      music = musicRangesFor(library, exemplar, {
        exclude: themeRanges,
        segment: { peakFrac: 0.7 + 0.3 * strictness },
      }).map((r) => ({
        id: r.id, segments: r.segments, error: r.error, separation: r.separation,
      }));
    }
  }
  return {
    assets,
    music,
    musicSeed,
    selected: [...selected],
    themes,
    topN,
    musicOn,
    grouped,
  };
}

/* --------------------------------------------------------- output/format -- */

function outputFormatFor(f) {
  if (f.container === 'matroska') return 'mkv';
  if (f.container === 'webm') return 'webm';
  if (f.container === 'mp4') {
    if (f.ext === '.mov') return 'mov';
    if (f.ext === '.m4v') return 'm4v';
    if (f.ext === '.m4a') return 'm4a';
    return 'mp4';
  }
  if (f.container === 'flac') return 'flac';
  if (f.container === 'mp3') return 'mp3';
  if (f.container === 'wav') return 'wav';
  if (f.container === 'aiff') return 'aiff';
  return f.ext.slice(1);
}

function cleanRanges(ranges) {
  return (Array.isArray(ranges) ? ranges : [])
    .map((r) => (Array.isArray(r) ? r : [r?.start, r?.end]))
    .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a)
    .map(([a, b]) => [a, b]);
}

function backupPathFor(f) {
  return join(backupRoot, ...f.rel.split('/'));
}

/* --------------------------------------------------------------- jobs -- */

const cutJobs = new Map();
let nextJob = 1;

function jobView(job) {
  return {
    id: job.id,
    status: job.status,
    total: job.total,
    results: [...job.results.values()].map((r) => ({ ...r })),
    backup: backupRoot,
  };
}

function startCutJob(body) {
  const job = {
    id: `job-${nextJob++}`,
    status: 'running',
    total: 0,
    pending: 0,
    results: new Map(),
  };
  const snap = body.snap === 'in' ? 'in' : 'out';
  const list = Array.isArray(body.files) ? body.files : [];
  for (const item of list) {
    const f = byId.get(String(item?.id));
    if (!f) {
      job.results.set(String(item?.id), { id: String(item?.id), status: 'error', error: 'unknown file' });
      continue;
    }
    const ranges = cleanRanges(item.ranges);
    if (!ranges.length) continue;
    const res = { id: f.id, status: 'queued', ranges: ranges.length, removedSeconds: 0, outputSeconds: 0 };
    job.results.set(f.id, res);
    job.total++;
    const backup = backupPathFor(f);
    if (existsSync(backup)) {
      res.status = 'error';
      res.error = `backup already exists: ${relative(backupRoot, backup)}`;
      continue;
    }
    if (!existsSync(f.abs)) {
      res.status = 'error';
      res.error = 'source file is missing';
      continue;
    }
    res.status = 'running';
    job.pending++;
    const tempPath = join(dirname(f.abs), `.sleep-filter-${job.id}-${randomBytes(4).toString('hex')}.tmp`);
    pool.submit({
      type: 'cut',
      path: f.abs,
      tempPath,
      ranges,
      opts: {
        mode: 'remove', snap, video: f.hasVideo === true,
        outputFormat: outputFormatFor(f),
      },
    }, {
      onStart: () => { res.status = 'running'; },
    }).then(async (m) => {
      const info = m.info ?? {};
      try {
        const st = await stat(f.abs);
        await mkdir(dirname(backup), { recursive: true });
        if (existsSync(backup)) throw new Error(`backup already exists: ${relative(backupRoot, backup)}`);
        await rename(f.abs, backup);
        try {
          try { await chmod(tempPath, st.mode); } catch { /* mode not critical */ }
          await rename(tempPath, f.abs);
        } catch (e) {
          try { await rename(backup, f.abs); } catch { /* surfaced below */ }
          throw e;
        }
        res.status = 'done';
        res.removedSeconds = info.removedSeconds ?? 0;
        res.outputSeconds = info.outputSeconds ?? 0;
        res.backup = relative(backupRoot, backup);
        res.bytes = statSync(f.abs).size;
        f.size = res.bytes;
        f.hasVideo = info.video ?? f.hasVideo;
      } catch (e) {
        res.status = 'error';
        res.error = e?.message ?? String(e);
        try { await unlink(tempPath); } catch { /* already gone */ }
      } finally {
        job.pending--;
        if (job.pending === 0) job.status = 'done';
      }
    }).catch(async (e) => {
      res.status = 'error';
      res.error = e?.message ?? String(e);
      try { await unlink(tempPath); } catch { /* already gone */ }
      job.pending--;
      if (job.pending === 0) job.status = 'done';
    });
  }
  if (job.pending === 0) job.status = 'done';
  cutJobs.set(job.id, job);
  return job;
}

/* ------------------------------------------------------------ preview -- */

async function clipWav(f, start, end) {
  const parts = [];
  let sampleRate = 16000;
  for await (const c of decodeWithFfmpeg(f.abs, {
    sampleRate, channels: 1, framesPerChunk: sampleRate,
    fromSeconds: start, toSeconds: end,
  })) {
    parts.push(c.data);
  }
  const total = parts.reduce((n, p) => n + p.length, 0);
  const plane = new Float32Array(total);
  let at = 0;
  for (const p of parts) { plane.set(p, at); at += p.length; }
  return encodeWav([plane], sampleRate);
}

/* ------------------------------------------------------------- HTTP -- */

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json',
  '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.flac': 'audio/flac',
  '.aif': 'audio/aiff', '.aiff': 'audio/aiff', '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska', '.webm': 'video/webm',
};
const token = randomBytes(16).toString('hex');

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function authorized(req, url) {
  return url.searchParams.get('token') === token || req.headers['x-sleep-token'] === token;
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let n = 0;
    const chunks = [];
    req.on('data', (d) => {
      n += d.length;
      if (n > 2 * 1024 * 1024) { reject(new Error('request body too large')); req.destroy(); return; }
      chunks.push(d);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function stateView() {
  return {
    root: inputRoot,
    backup: backupRoot,
    cache: cacheRoot,
    analysisMode,
    grouped,
    files: files.map((f) => ({
      id: f.id, rel: f.rel, name: f.name, size: f.size, ext: f.ext,
      container: f.container, kind: f.kind, hasVideo: f.hasVideo,
      duration: f.duration, status: f.status, progress: f.progress, error: f.error,
    })),
    analysis: { done: doneCount, total: files.length, ready: doneCount === files.length },
  };
}

function serveStatic(req, res, pathname) {
  let relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  try { relPath = decodeURIComponent(relPath); } catch { /* keep raw */ }
  if (relPath.includes('..') || relPath.includes('\\')) { res.writeHead(400); res.end(); return; }
  const allowed = STATIC_FILES.has(relPath) || relPath.startsWith('src/') || relPath.startsWith('audio-decode/');
  if (!allowed) { res.writeHead(404); res.end('not found'); return; }
  const abs = resolve(ROOT, relPath);
  if (!abs.startsWith(ROOT + sep)) { res.writeHead(404); res.end('not found'); return; }
  let st;
  try { st = statSync(abs); } catch { res.writeHead(404); res.end('not found'); return; }
  if (!st.isFile()) { res.writeHead(404); res.end('not found'); return; }
  const type = MIME[extname(abs)] ?? 'application/octet-stream';
  res.writeHead(200, { 'content-type': type, 'content-length': st.size, 'cache-control': 'no-store' });
  createReadStream(abs).pipe(res);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  try {
    if (p === '/api/config') {
      sendJson(res, 200, { cli: true, token, analysisMode, grouped });
      return;
    }
    if (!p.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
      serveStatic(req, res, p);
      return;
    }
    if (!authorized(req, url)) { sendJson(res, 403, { error: 'forbidden' }); return; }

    if (p === '/api/state' && req.method === 'GET') { sendJson(res, 200, stateView()); return; }

    if (p === '/api/detect' && req.method === 'POST') {
      const body = await readJson(req);
      if (doneCount < files.length) { sendJson(res, 409, { error: 'analysis is not complete yet' }); return; }
      sendJson(res, 200, await detect(body));
      return;
    }

    if (p === '/api/cut' && req.method === 'POST') {
      const body = await readJson(req);
      if (doneCount < files.length) { sendJson(res, 409, { error: 'analysis is not complete yet' }); return; }
      const job = startCutJob(body);
      sendJson(res, 200, { id: job.id });
      return;
    }

    if (p.startsWith('/api/jobs/') && req.method === 'GET') {
      const id = decodeURIComponent(p.slice('/api/jobs/'.length));
      const job = cutJobs.get(id);
      if (!job) { sendJson(res, 404, { error: 'unknown job' }); return; }
      sendJson(res, 200, jobView(job));
      return;
    }

    if (p === '/api/file' && req.method === 'GET') {
      const id = url.searchParams.get('id') ?? '';
      const f = byId.get(id);
      if (!f) { sendJson(res, 404, { error: 'unknown file' }); return; }
      let st;
      try { st = statSync(f.abs); } catch { sendJson(res, 404, { error: 'file missing' }); return; }
      const range = req.headers.range;
      const type = MIME[extname(f.abs)] ?? 'application/octet-stream';
      if (range) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (!m) { res.writeHead(416); res.end(); return; }
        let start = m[1] === '' ? null : Number(m[1]);
        let end = m[2] === '' ? null : Number(m[2]);
        if (start === null) { start = Math.max(0, st.size - (end ?? 0)); end = st.size - 1; }
        else if (end === null || end >= st.size) end = st.size - 1;
        if (start > end || start >= st.size) { res.writeHead(416); res.end(); return; }
        res.writeHead(206, {
          'content-type': type, 'content-length': end - start + 1,
          'content-range': `bytes ${start}-${end}/${st.size}`, 'accept-ranges': 'bytes',
        });
        createReadStream(f.abs, { start, end }).pipe(res);
      } else {
        res.writeHead(200, { 'content-type': type, 'content-length': st.size, 'accept-ranges': 'bytes' });
        createReadStream(f.abs).pipe(res);
      }
      return;
    }

    if (p === '/api/clip' && req.method === 'GET') {
      const id = url.searchParams.get('id') ?? '';
      const f = byId.get(id);
      if (!f) { sendJson(res, 404, { error: 'unknown file' }); return; }
      const start = Number(url.searchParams.get('start'));
      const end = Number(url.searchParams.get('end'));
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
        sendJson(res, 400, { error: 'start and end are required' }); return;
      }
      const wav = await clipWav(f, start, end);
      res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': wav.length });
      res.end(wav);
      return;
    }

    sendJson(res, 404, { error: 'not found' });
  } catch (err) {
    try { sendJson(res, 500, { error: err?.message ?? String(err) }); } catch { res.end(); }
  }
});

server.listen(port, host, () => {
  const addr = server.address();
  const url = `http://${host}:${addr.port}/`;
  console.log(`serving ${files.length} media file(s) from ${inputRoot}`);
  console.log(`backup directory: ${backupRoot}`);
  console.log(`open ${url}`);
  if (openBrowser) {
    const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
    const openArgs = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
    try {
      const child = spawn(cmd, openArgs, { detached: true, stdio: 'ignore' });
      child.on('error', () => {});
      child.unref();
    } catch { /* best effort */ }
  }
});

const shutdown = () => {
  for (const w of pool.workers) { try { w.terminate(); } catch { /* gone */ } }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
