# sleep filter

Do you fall asleep to old TV shows?
Do their theme music and end credits wake you up?
Do you have to skip the musical episodes because they're distracting?

Sleep filter is a website that:

- identifies common audio elements among a group of files
- identifies music in files
- cuts the above from audio, or from a video's sound and picture together
- saves the results back to a directory

The web app works completely in your browser without any server backend; nothing
is uploaded anywhere. A local CLI mode adds a Node server so a directory can be
scanned and the same interface used without uploading (see below). It's fast and
pretty good.

Drop some audio or video files in to the box. A video keeps its picture and its
container when cut; the result has the music's seconds gone from both tracks.

## How it works

```
file ─► demux ─► decode ─┬─► PHASE 1  per episode, in workers
                         │     chroma · landmarks · features
                         │
                         └─► PHASE 2  cross-episode, main thread
                               discovery ─► refine ─► segmentation ─► cut ─► mux
```

Two phases because phase 1 is heavy and embarrassingly parallel — one worker per
file — while phase 2 needs every episode at once and takes seconds. That split is
what lets the page show a moving progress bar instead of freezing.

### 1. Reading the file

Everything is normalised to **8 kHz mono** as it streams in. That is the analysis
rate: chroma lives below 2 kHz, the speech cue below 4 kHz, and 8 kHz keeps a
22-minute episode at ~42 MB instead of the ~500 MB it would occupy as 48 kHz
stereo float. Downmixing and resampling happen here rather than in the decoder,
which stays a dumb container/codec layer.

### 2. Phase 1 — what one episode becomes

Four passes over that mono buffer, each producing something small and
structured-cloneable — plus a fifth at 11 kHz for CFA (see
[CFA does not move to 8 kHz](#cfa-does-not-move-to-8-khz)):

- **Chroma** — 12 pitch classes per frame at ~15.6 fps. Each frame is *centred*
  (the time-mean subtracted) and L2-normalised. Centring is not optional: without
  it every frame correlates with every other at ~0.9 and the similarity measure
  is worthless.
- **Landmarks** — Shazam-style spectral peak pairs, hashed as
  `(freq₁, freq₂, Δt)`. This is what finds audio that repeats.
- **Features** — six numbers per frame: level, bass ratio, spectral flatness,
  spectral flux, 4 Hz modulation energy, and chroma self-similarity. CFA adds one
  more series, on its own 11 kHz stream.
- **Dialog** — three more series aimed at speech over music (see
  [Dialog over music](#dialog-over-music)). It runs last because it needs the
  feature frame grid.

Together these are ~1 MB per episode. The 42 MB of PCM is released.

### 3. Phase 2 — finding audio that repeats

Landmarks are matched between every pair of episodes, and each match votes for a
time offset. A real recurring asset produces a sharp spike in that offset
histogram; coincidental matches spread out.

The trap here is **dilution**. A 13-second theme inside a 22-minute episode is
about 1% of the signal, so averaging similarity across the whole overlap buries
it completely. Everything in this stage is built around not doing that:

- Each pair contributes only its strongest few offset bins, chosen against an
  **adaptive** threshold (mean + 5σ of its own histogram) — an absolute vote
  count is meaningless across corpora, since with 19 episodes the noise floor
  sits above any fixed number.
- The extent of an occurrence is the **densest window containing 85% of its
  votes**, not the min/max, which a couple of stray votes would stretch across
  the whole episode.
- Episodes whose evidence is far weaker than the median are marked **absent**
  rather than handed a fabricated position.
- An occurrence longer than **90 s** is marked absent outright. This catches the
  case where a small corpus lets generic content clear the peak threshold and the
  votes smear instead of clustering — a failure that produced a "658-second clip"
  before it was bounded.

Fingerprints locate an asset to ~1–2 s. **Refinement** then re-locks the offset
per episode against the chroma profile and reads the extent off it, because that
boundary is a cliff (0.99 inside, 0.07 outside) and the cut point is therefore
well determined.

### 4. Finding music inside one episode

A different problem: no repetition to lean on. Instead it learns what music looks
like *in this show*, using the detected theme as the positive example, and scores
every frame with a linear discriminant.

That is chicken-and-egg, because the theme itself comes from matching episodes
against each other: **common clips need at least two files** by construction,
while this stage is per-episode and must run on any number of them. With no theme
to learn from it picks its own example instead: the 10 seconds that are loudest
and least syllable-modulated, scored `level − 30 · mod4`. That is the audio most
obviously *foreground music*, which is what this stage is after.

The obvious alternative, the end credits, measures much worse, which is worth
recording because it is the first thing one would reach for. On this corpus the
credits' `mod4` (0.240) sits barely above non-music audio (0.195), so calibrating
on them teaches the discriminant that music may be that speech-like — and
dialogue-under-music starts to pass. Over 18 episodes, against what the theme
calibration agrees is music:

| exemplar | separation | music | not music |
|---|---|---|---|
| theme (reference) | 1.63 | 1417 s | 0 s |
| end credits, 45 s | 0.86 | 1176 s | **1930 s** |
| loudest, least speech-like 10 s | **1.81** | 1029 s | **66 s** |

Every window from 10 s to 30 s and every weight from 10 to 60 kept the known
false positive out, so this is a plateau rather than a tuned point. It is still
the fallback rather than the default, and the page says when it is in use.

Measured on real episodes, `logRms` earns almost no weight — its variation
*within* a class (silence through speech) dwarfs the difference between classes.
So the score cannot separate a quiet passage from music, and the false positives
were exactly that: room tone, low drones, scenes under a music bed. Music-like in
timbre, far below it in level.

Hence three guards on top of the score:

- **A peak floor** — a run must reach 70% of the way from the decision threshold to
  the mean score of the theme frames. It is expressed *relative to the
  calibration* because the discriminant score is only defined up to an affine
  transform: an absolute floor that once meant "no floor" ended up sitting above
  the theme's own average score and was quietly deleting real music. It kept the
  stage at 14 of 18 episodes; relative, it reaches 18 of 18.
- **A level gate** — a proposed cue must be within 8 dB of the level of the music
  exemplars, measured against that episode's own mix so it survives differently
  mastered files. This is also what the goal implies: *music under dialogue is
  fine to keep*, and that is the quiet case.
- **A ceiling** — one cue cannot exceed a quarter of the episode.

#### Two more detectors, unioned in

The exemplar detector asks one question — *does this look like the title theme?* —
and that is also its weakness: it cannot see music that does not resemble the
theme, so cues, interludes and songs go past. Two single-feature detectors are
therefore unioned into its output. Each is calibrated the same way (no absolute
threshold): the decision point is the midpoint between the series' mean over the
music exemplars and its mean over everything else in the episode.

- **`chromaSelf`** — chroma self-similarity: harmony that holds still and repeats.
- **CFA** — Continuous Frequency Activation, after the DAFx-07 paper: a sustained
  narrow-band tone, which speech (sweeping formants) and noise do not produce.
  It is level-invariant, which matters because the level gate deliberately keeps
  quiet music-like clusters.

Measured against 56 rows across three episodes that were judged by ear, over the
134 rows any of twelve techniques fired on:

| rule | rows hit | false alarms | precision | recall | F1 |
|---|---|---|---|---|---|
| exemplar only | 11 | 0 | 100% | 37% | 0.54 |
| + `chromaSelf` | 16 | 0 | 100% | 53% | 0.70 |
| + CFA | 16 | 0 | 100% | 53% | 0.70 |
| **+ both** | **20** | **0** | **100%** | **67%** | **0.80** |

They are close to disjoint, which is why both are here: each adds four rows the
other does not, and they share one. Neither ever fired on a row judged *not*
music, alone or together.

**No widening.** An extra is dropped when it overlaps something already kept, so
the extras only fill gaps. Their bounds are wider than the exemplar's on rows
both agree about, and one verdict per row does not certify that the extra seconds
are music — 53% of the union's added seconds would have been that kind of
widening. Filling only the gaps keeps every second attributable to a segment some
detector found on its own.

**This roughly doubles the audio that gets cut**, and that is the honest cost:
1417 s → 3289 s over 18 episodes (2.32×), median per episode 2.24×, worst cases
S02E04 6.8× and S02E09 6.1×. The precision figure above does not cover it — those
verdicts are on rows some technique flagged, while the extra seconds here are
mostly on rows nobody has judged. `musicRangesFor(..., { extraDetectors: false })`
turns the union off and reproduces the exemplar-only result exactly.

#### CFA does not move to 8 kHz

CFA is the one feature that does not run at the pipeline's 8 kHz. Porting it down
was tried and rejected on measurement, because the two rates change two things at
once: 21 bins is a 226 Hz emphasis window at 11 kHz but 164 Hz at 8 kHz, and 100
frames is 2.3 s but 3.2 s. All four 8 kHz variants are worse in the union, and
the Hz-matched one is *better* standalone yet still worse, so this is not a
tuning problem:

| CFA configuration | CFA alone | + `chromaSelf` + CFA |
|---|---|---|
| **11.025 kHz, 21 bins, 100 frames** | **13 hit / 0 FA** | **20 hit / 0 FA, F1 0.80** |
| 8 kHz, 21 bins, 100 frames | 11 / 0 | 18 / 0, F1 0.75 |
| 8 kHz, 21 bins, 72 frames | 11 / 0 | 17 / 0, F1 0.72 |
| 8 kHz, 29 bins (Hz-matched), 100 frames | 14 / 0 | 18 / 0, F1 0.75 |
| 8 kHz, 29 bins, 72 frames | 12 / 0 | 18 / 0, F1 0.75 |

The same three music rows are missed by every 8 kHz variant. So `EpisodeAnalyzer`
resamples a second stream at 11.025 kHz when `cfa: true`, which costs a second
`MonoResampler` during decode and a second STFT pass in `finish()` — measured at
**~1.4× the features pass** (decode 2.3 s, features 1.3 s, cfa 1.9 s,
fingerprints 0.5 s on a 22-minute episode), so the progress meter weights it
accordingly.

#### Dialog over music

Removing a stretch of music that has speech over it removes the speech too. This
stage marks those stretches so it is visible which cuts will take dialogue with
them.

It is **not** a speech-or-music classifier. Both are present at once, so the
question is whether speech is audible *inside* a music bed. The cue comes from
Karnebäck's low-frequency-modulation work: the useful information is not how much
low-frequency modulation there is — music has plenty, that is the beat — but how
it is distributed **across bands**. In music one source modulates every band
together; in speech each band moves on its own.

Measured against **109 hand-judged 6 s windows across 7 episodes** (58 of them
with dialog under music), scored by AUC so no threshold choice is baked in:

| detector | AUC |
|---|---|
| 4 Hz modulation (the existing production feature) | 0.783 |
| 4 Hz modulation in 300–3400 Hz | 0.757 |
| periodicity (80–300 Hz voicing) | 0.721 |
| LF modulation std in 400–1700 Hz | 0.668 |
| **level alone (control)** | **0.398** |
| band synchrony | 0.600 |
| **the shipped combination** (`mod4` + speech-band + synchrony) | **0.835** |

The level control matters: dialogue-under-music is *not* simply louder, so none
of this is loudness in disguise. And `band synchrony` is the clearest evidence
for Karnebäck's actual claim — alone it is weak (0.600, and below chance on two
episodes), yet it is in every winning combination, because it measures a
*different* kind of thing from the modulation magnitudes.

The three series are combined with **fixed corpus-wide constants, not per-episode
ones**. Per-episode standardisation was tried and is worse (AUC 0.800) — and worse
in a way that matters: it centres every episode on its own mean, so a threshold
can no longer mean "there is no dialog here", and every episode would flag its own
top fraction regardless of content.

The threshold is a precision/recall choice, and the honest numbers are worse than
an earlier 3-episode sample suggested (which put precision at 1.00 for the 30%
budget):

| threshold | music flagged | precision | recall |
|---|---|---|---|
| 0.0 | 49% | 0.77 | 0.71 |
| **0.3 (default)** | **28%** | **0.84** | **0.45** |
| 0.5 | 18% | 0.90 | 0.31 |
| 1.0 | 3% | 1.00 | 0.05 |

Precision never exceeds ~0.90 anywhere on the curve, so "no false alarms" is not
available. On the real corpus the default flags 27% of proposed music seconds
(113 of 392 segments), against 28% on the survey windows — the same behaviour on
material neither the threshold nor the constants were fitted to.

Flagged segments carry a `speech` badge and **are cut by default like any other
music** — the flag is an annotation, not a decision. Given the precision above,
that is the deliberate choice: at 0.84 precision, protecting every flagged segment
would leave a sixth of the protected music in for no reason, so the marker informs
the per-segment tick rather than setting it. Two caveats worth carrying:
Karnebäck documents that **sung vocals are confused with speech**, so a vocal cue
may read as dialog; and the constants are fit on one show, so they would want
re-deriving before this is trusted on different material.

### The one knob

There is one user-facing setting for this stage, from *cut more* to *cut less*.
It is the peak floor: how much of a run's own prominence above the decision
threshold a segment must reach before it counts as music.

| slider | peak floor | corpus | theme coverage |
|---|---|---|---|
| cut more (0, the default) | 0.70 | 146 segments / 1417 s | 18/18 |
| 50 | 0.85 | 144 / 1408 s | 18/18 |
| cut less (100) | 1.00 | 114 / 1233 s | 18/18 |

At 0 the configuration is exactly what it was before the knob existed, which is
why that is the default: adding the control changed no existing result. Raising
it gives up short and marginal runs, and costs no theme coverage at any setting.
The value is remembered between visits, and the hint under the slider says what
the current setting does.

Only the music stage reads the knob, so moving it recomputes phase 2 and nothing
else — no frame is decoded again and no common clip is re-discovered. The hint
and the saved value follow the slider as it moves; the recompute waits for
`change` rather than `input`, because a range input fires `input` on every pixel
of a drag.

There was a second setting here until it was measured and removed — a weight on
an 80–300 Hz "voice" cue meant to keep dialogue out of the cuts. It did not do
that, and the measurement is worth keeping even though the code is gone.

Where a segment *ends* is a separate tuned decision from whether it is music. A
run is detected on a median-filtered score, which is robust but smears the
boundary; each edge may then reach a fraction of the run's prominence below the
detection threshold. That fraction was 0.35 and is now 0.10, because measurement
said the outward reach was eating speech: across 147 segments the frames it added
averaged `mod4` 0.175, against 0.123 in the music core and 0.215 for non-theme
audio. Tightening it gives back 69.5 s over the corpus with no episode losing its
segments and theme coverage unchanged at 18/18. Auditioned as clips with the cut
boundaries marked, the tightened rule is the one that stopped taking dialogue.

Anything already being cut as a common clip is excluded, so the same seconds are
never proposed twice.

### 5. Cutting

Music spans are removed by **dropping whole frames and re-muxing the rest** —
AAC, FLAC and MP3 frames are independently decodable, so the surviving audio is
bit-identical to the source rather than approximately so. That is a bonus rather
than the point: the goal is that it works at all, and re-encoding would be
acceptable if it bought more coverage. Where a format allows it cheaply, it is
free.

Each container needs its own handling, and each has a trap:

| container | how | trap |
|---|---|---|
| MP4 / M4A / MOV | rebuild `moov`, copy the codec config verbatim | the `edts`/`elst` edit list must be re-emitted, or output is shifted by the AAC priming |
| FLAC | drop frames, rewrite `STREAMINFO` | frames carry no length field — boundaries must be found by parsing headers and checking their CRC-8 |
| MP3 | drop frames | LAME's `Xing`/`Info` header declares the *original* length, so a 60 s cut still reports 90 s until it is rewritten |
| WAV / AIFF | copy the header, patch three length fields | none — PCM is byte-addressable, so the cut is exact arithmetic |

Matroska/WebM video is cut without writing a Matroska muxer here: the vendored
mediabunny copies the packets into a temporary MP4 (no re-encode), the MP4
cutter removes the keyframe-snapped spans, and a second copy moves the result
back into its original container. Audio-only Matroska/WebM is still read-only —
the audio cutter has no round-trip path.

Video is cut by the same rule, with one constraint audio does not have: the
picture can only resume on a keyframe. Every edge therefore snaps to a keyframe,
and the page offers the two possible directions — **remove the extra scene**
(snap outward, the default) or **keep the extra music** (snap inward). The choice
is remembered between visits. With the 2 s GOP of the test fixture, either
direction can add or lose up to 2 s at an edge.

Sound is cut against the same edges, but AAC frames are ~21 ms and keyframes are
seconds apart, so the two grids cannot agree exactly. The number of frames kept
for each span comes from the *cumulative* rounded output position, not from that
span's own end — rounding each end independently rounds every 2 s span up on a
48 kHz track, which walked the audio a frame further ahead at every cut. The
start frame is still chosen from the original timeline, so the sound stays on
the right content. `test/video.mjs` measures 10.7 ms worst case at a splice,
with the two track lengths within one audio frame of each other.

The picture is copied sample for sample. `stss` is rebuilt from the surviving
keyframes, `ctts` is carried through untouched so the B-frame pattern does not
have to be re-derived, the track matrix and display size are preserved, and the
edit list keeps the composition offset. The test checks that every kept span
starts on a sync sample and that decoded frame hashes are the source's own frames
with the removed span absent — not merely that the output plays.

Export reads only the `moov` box and assembles the output from slices of the
input `File`, so a multi-gigabyte episode is not copied into memory a second
time. Analysis still reads the whole file; see the limitations.

Tags ride along: the source's `udta` box is copied **verbatim** rather than
re-parsed, so every atom survives whether or not the code knows what it means.
A `chpl` chapter list is the exception when the picture is kept — its timestamps
describe the original timeline, so it is dropped. Output keeps the input's stem;
an audio-only cut is `.m4a`, and a cut that kept its picture is `.mp4`.

## Supported formats

| container | codec | analysis | cutting |
|---|---|---|---|
| MP4 · M4A · MOV | AAC (audio), H.264 (video, tested) | ✅ tested, including files with a video track | ✅ audio; ✅ picture, keyframe-snapped |
| FLAC | FLAC | ✅ tested | ✅ |
| MP3 | MP3 | ✅ tested | ✅ |
| WAV · AIFF | PCM | ✅ tested, incl. `WAVE_FORMAT_EXTENSIBLE` | ✅ |
| MKV (Matroska) · WebM | AAC, Opus, Vorbis, FLAC, MP3, PCM, … | ✅ anything this browser can decode | ✅ video via lossless round-trip; ❌ audio-only |
| Ogg · WMA · AVI | anything | ❌ no demuxer | ❌ |

**MKV and WebM are read by a vendored demuxer, not a hand-written one.** EBML
(variable-length integers, a nested element tree, block lacing, per-codec
`CodecPrivate`) is a far bigger job than the ISO-BMFF parser, so `mediabunny`
does it — one self-contained 692 KB ESM file (177 KB gzipped), MPL-2.0, fetched
**lazily**: a run that never opens an EBML file never downloads it. Everything
after the demux is unchanged: WebCodecs still does the decoding.

WebCodecs has to be available *where the work runs*, and that is a worker. A
browser that exposes `AudioDecoder` only to the window (older Chrome) is detected
at load and falls back to analysing on the main thread: slower to stay
responsive, and one file at a time, but it works instead of reporting an
unsupported file. The page says so under the drop zone when it happens. Updating
the browser restores the pooled, multi-worker path.

HE-AAC is the exception worth knowing about. A `CodecPrivate` signalling SBR or
PS makes the profile string `mp4a.40.5`/`mp4a.40.29`, which Chromium's WebCodecs
validation refuses even though its decoder handles both. The config is restated
and re-checked against the real decoder rather than believing that verdict — see
`audio-decode/README.md`.

The remaining unsupported formats are missing a *demuxer*, not a decoder.
WebCodecs decodes Opus, Vorbis and AC-3 perfectly well — it simply cannot find
the frames in Ogg or AVI. Those files report an error and are neither converted
nor uploaded; there is no fallback decoder in the page (the ffmpeg path in
`audio-decode` is Node-only and reachable only from tests).

Cutting an MKV/WebM video takes a lossless round-trip through MP4: mediabunny's
`Conversion` copies the encoded packets into MP4, the cutter produces the MP4,
and a second `Conversion` writes MKV or WebM again. The round-trip is forced to
copy; a codec that cannot be copied fails by name instead of being transcoded.
The intermediate MP4 is buffered in memory, so this suits episode-sized files
(the 3rd Rock MKVs are ~100 MB each) rather than multi-gigabyte video. Audio-only
MKV/WebM remains unsupported.

## Running it

```bash
python3 -m http.server 8000        # from the repo root
open http://127.0.0.1:8000/
```

No build step: the page is plain ES modules, and it sits at the repo root so its
imports of `./src` and `./audio-decode/src` resolve as they are. Dropping files
starts analysis immediately — there is no "analyze" button.

GitHub Pages has no way to publish a subdirectory at `/` — `deploy-pages` serves
the artifact it is handed at the site root, verbatim, and the only folder names a
branch deploy accepts are `/` and `/docs`. So `scripts/build-site.mjs` copies the
page and both library trees into `_site/`, which is exactly what the
[Pages workflow](.github/workflows/pages.yml) uploads:

```bash
node scripts/build-site.mjs
python3 -m http.server 8000 --directory _site    # the published build, byte for byte
```

## CLI mode (a directory + local server)

```bash
node cli.mjs /path/to/shows --analysis themes|full
                       [--backup DIR] [--cache DIR] [--no-cache]
                       [--jobs N] [--port N] [--host HOST] [--no-open]
```

`--analysis` is required:

- `themes`: decode, chroma and fingerprints only. Skips features/CFA/dialog and
  disables general-music detection in the page. Cached separately from full.
- `full`: everything, including general music.

Requires **ffmpeg and ffprobe on `PATH`** (Node has no audio decoder; the CLI
uses audio-decode's ffmpeg backend). `cli.mjs` recursively scans the directory
for supported video and audio media, ignoring thumbnails/subtitles, starts a
loopback HTTP server, and opens the page. Analysis, detection, previews and
cutting run on the Node server; the browser is just the verification UI. No
upload endpoint exists in this mode.

Phase-1 analyses are cached on disk by default under the OS temp directory,
`<tmp>/sleep-filter-cache/<hash-of-input-dir>` (so a recreated container's
empty `/tmp` clears them; use `--cache DIR` for a persistent cache), so restarts
and page reloads do not re-decode the corpus.
The cache is keyed by each file's relative path, size, mtime, cache version and
analysis mode; phase-2 discovery results are cached separately under `assets/`. Writes
are atomic and a cache write failure is only a warning — the analysis still
completes. Cache files are disposable (`--no-cache` disables them), and can be
large (fingerprints are tens of MB per episode). They are invalidated when the
source file changes. Note `/tmp` is cleared when a container is recreated, not
necessarily by a plain `docker restart` of the same container.

Clicking **Go** cuts the selected files and **replaces each original in place**,
keeping its exact filename and container format. Before replacement the original
is moved to a mirrored backup tree — by default `<dir>-backup` (or `--backup`).
The new file is written to a temp file beside the original and atomically renamed
into place; a failed cut leaves the original untouched, and an existing backup is
never silently overwritten. JPGs, subtitles, and other files in the tree are left
alone. `--jobs` controls the server worker pool. Its default is derived from the
machine: the available CPU count and 40% of total RAM at an estimated 500 MB per
job, whichever is smaller (at least 1); there is no fixed ceiling. `--jobs N`
overrides it. The CLI also raises Node's default ~4 GB heap to 40% of RAM when
needed, because a season's retained analyses exceed the default.

Phase-2 common-theme discovery runs automatically in the background as soon as
phase 1 completes (or the analysis cache is loaded), split across up to
`min(jobs, 16)` worker threads: each worker keeps a slice of the filtered
fingerprint maps and returns pair peaks for each reference trial; the main
thread chooses references and aggregates/ranks the peaks. Reference selection
uses document-frequency counts rather than an all-pairs scan, and includes the
first and last episodes as well as the medoid and spread picks so an asset that
only appears in part of a long run (an opening or closing theme) still gets a
reference containing it. The winning run is chosen by its two strongest
candidates rather than only its single best asset, which keeps both themes
instead of dropping the runner-up. The result is cached under `assets/`, so a
themes-only page request after this point is effectively instant.

When the input has multiple top-level subdirectories with at least two files
each (for example `Season 1/`, `Season 2/`, ...), discovery runs separately per
group and labels each asset with its group; support is shown within that group
and the top-N setting applies per group. This keeps season-specific versions of
an opening or closing theme from being averaged into a short common fragment.
A flat directory or a group layout with too few files falls back to one
whole-input discovery. Files with no cuts detected are left unchanged.

The analysis worker pool already runs parallel phase-1 jobs; cutting uses a
`worker_threads` pool in the same server. The static web app (`index.html`
served normally) keeps its browser-only upload/export path unchanged.

## Verification

Measured on a 19-episode corpus, and asserted by the test suite:

| | |
|---|---|
| theme discovered | **18 of 19** episodes |
| cut positions vs independent ground truth | **mean 0.81 s, max 0.83 s** |
| general-music stage | segments in **18 of 18** episodes; union adds 246 segments, 1417 s → 3289 s |
| dialog-over-music | flags **27% of proposed music seconds**; 113 of 392 segments |
| level gate (hand-labelled) | **5 of 6** false positives removed, **5 of 5** confirmed cues kept |
| time per 22-minute episode | ~7.4 s under Node (decode 31%, features 19%, cfa 26%, dialog 17%, fingerprints 7%) |

**The browser splits that time completely differently.** Measured on the same
kind of episode through WebCodecs: **decode 73%**, features 8%, cfa 10%,
dialog 7%, fingerprints 2%.
Decoding dominates in a page in a way it never does through ffmpeg, which is why
the progress meter learns each backend's split at runtime and remembers it — the
figures above would put the bar at 27% when half the wall clock had passed.

The page is verified end to end in a real browser: the module graph loads,
WebCodecs decodes MP4/AAC, the phase-1 worker pool runs and transfers its buffers
back, phase 2 discovers and refines, and the cut writes output files.

```bash
npm test                      # lint + regression + video-export + cli-server + real-audio integration
npm run lint                  # oxlint alone, ~4 ms
npm run test:cli              # CLI server tests (skipped without ffmpeg)
cd audio-decode && npm test   # demux / decode / cut / format / video coverage
```

Counts, all green: regression 59, video-export 16, cli-server 19, integration
21, formats 47, cut 29, demux 41, decode 24, video 58. The video/CLI suites
generate their own fixtures with ffmpeg, so they need no corpus.

`npm test` begins with [oxlint](https://oxc.rs) — one devDependency, a Rust
binary, 4 ms over the whole tree, configured by `.oxlintrc.json`. It is there
because of a specific failure: a rename landed at a use site but not at its
declaration (`protectedSuffix` in `renderMusic`), `node --check` passed it, and
the page threw on the single-file path. That is `no-undef`, which oxlint has.

Two things about the setup are deliberate. The browser and worker globals are
declared explicitly rather than by enabling a preset, so a *new* undefined name
is an error instead of being lost among builtins. And `unicorn/no-new-array` is
turned off: the rule flags `new Array(n).fill(null)`, which is the readable way to
build the fixed-length ring buffer in `discovery.mjs`, and the suggested
alternative allocates more.

`test/undefined.mjs` still exists and still runs. It is a zero-dependency scope
check written for this codebase, and it covers the same ground for anyone running
`node test/regression.mjs` directly without having installed anything. The integration suite **skips cleanly** without a corpus, and asserts
the numbers above rather than asserting "it ran".

Several tests exist because a claim was wrong once. The span cap is tested by
requiring the smear to be *reproducible with the guard off*, since a test that
cannot fail proves nothing. The chroma handoff and the fused spectral pass are
asserted **bit-identical** rather than close, because chroma positions every cut.

The regression suite also scans `main.js`, `worker.mjs`, `pipeline.mjs` and `src/`
for identifiers that are used but never declared (`test/undefined.mjs`).
`node --check` proves a file parses, not that its names resolve: renaming a
variable at its use site but not at its declaration parses perfectly and throws
only on the branch that reaches it. That is how `protectedSuffix`, left behind by
a rename in `renderMusic`, passed a green test run, got pushed, and broke the page
on the single-file path — the one path no test exercised. The scan is deliberately
conservative (it skips strings, comments, regexes, template text, property
accesses and object keys, and only reads a parenthesised list as parameters when
a definition body follows), so it would rather miss a use than invent one.

## Known limitations

- **Segmentation is marginal.** Calibration separation is ~1.4 pooled SD, so it
  runs near its decision boundary and marginal episodes flip on small decode
  differences. It is assistive, not automatic.
- **The general-music thresholds are tuned on 11 hand-labelled segments from 2
  episodes**, so the 8 dB level gate is provisional.
- **The peak floor's 0.7 rests on one listening pass, and the false-positive rate
  was never counted.** Making it relative roughly doubles what the general stage
  proposes — 729 s to 1417 s across the 18 episodes, about 79 s per episode
  instead of 40 s — and all 146 segments were auditioned as clips. The verdict
  was that most of them are music worth removing, so the floor stands; "most" is
  not "all", and how many are not was not recorded. 0.9 or above loses the cue
  that prompted the change.
- **Small corpora are materially weaker.** The theme stage is validated on 19
  episodes; run over five, the adaptive peak threshold cannot reject generic
  content and occurrences smear. Bounded now, but the list deserves a closer look
  on a small run. Concretely: at three files a theme is still located cleanly
  (11.1 s span) but only two episodes carry it, so a majority is accepted there;
  at **two files the votes smear across 100–200 s and nothing is found at all**.
  That is the 90 s guard rejecting a smear rather than a miss, and it is left
  that way on purpose — accepting it would cut minutes of dialogue.
- **The single-file exemplar is a heuristic, and no better one was found.** With
  no common clip it calibrates on the 10 s maximising `level − 30·mod4`. That has
  been heard once: S01E06 on its own proposes 7 segments and all 7 were music
  worth removing — precision on **one episode**, not recall, from one listener.

  It picks the **end credits** in most episodes, which is why it works: the
  credits are real music. It fails when something louder and less modulated
  outbids them, which is what happens in S02E05, where it selects 8:38 — a scene
  of a man talking — and then naturally proposes that scene as music.

  Six replacements were measured against the theme-seeded result (interval
  Jaccard, meaned over 18 episodes; higher is better):

  | picker | agreement | S02E05 picks |
  |---|---|---|
  | **`level − 30·mod4` (current)** | **0.724** | 8:38 talking |
  | loudest | 0.557 | 2:57 theme |
  | best 10 s within the last 45–120 s | 0.516–0.533 | credits |
  | `chromaSelf + flatness` | 0.312 | 2:56 theme |
  | credits, whole 40 s | 0.307 | — |
  | `chromaSelf` | 0.191 | 7:45 |
  | `flatness` | 0.091 | 13:16 |

  So the obvious fixes are all worse on average, including restricting the search
  to the credits — which fixes S02E05 and loses more elsewhere. The guess is
  load-bearing and nothing hand-built beat it; removing the guess needs the user
  to designate an example, not a better heuristic. It has also never run on
  material that is not a TV episode.
- **Extents run slightly short** against ground truth. The start is reliable; the
  tail is under-measured. Prefer padding the end over trusting the raw span.
- **There is no working speech detector, and loud dialogue is the price.** Three
  attempts, all measured:

  `mod4`, the cue the stage still uses, is largely a **level proxy** rather than a
  speech cue: it removes the envelope's DC against the whole episode's mean, so a
  loud passage carries a constant into the denominator and its ratio is crushed.
  On S02E05 a man talking at 8:42 measures 0.294 when the band is analysed
  directly and 0.066 through the feature. The title theme is crushed the same way
  — it is loud too — which is what makes the feature *look* discriminative:
  theme 0.072–0.090 against 0.177–0.203 for the rest of the episode. Computed
  level-invariantly, by subtracting a local mean and by dividing by one, the gap
  closes entirely: 0.240–0.248 against 0.219–0.243. It is kept only because the
  discriminant is fitted around it.

  **Low-band flux** (80–300 Hz) was tried as a replacement and separates nothing:
  the music bed dominates that band in both dialogue-under-music and
  music-with-talking, so the dialogue scored 0.253 against 0.250 and 0.252 for
  the two passages it had to tell apart.

  **Pitch tracking** (autocorrelation over 80–300 Hz) came out inverted:
  periodicity is identical for speech and music (0.389 against 0.388–0.406) and
  pitch jitter is 2–5× *higher* for music (0.41–0.48 against 0.09–0.18), because
  a steady speaker barely moves while music tracks melody. The one gap that
  appears — voiced fraction, speech 0.51–0.55 against music 0.58–0.67 — is a
  margin of 0.03, and club music with shouting over it sits below both at
  0.31–0.39, so thresholding it would fix one case by breaking another.

  So loud dialogue with no music at all can be proposed, and no slider position
  fixes it. Untick it. This is a missing capability, not a mis-tuned number.
- **A published music detector was ported and did not transfer.** Seyerlehner et
  al., *Automatic Music Detection in Television Productions* (DAFx-07) is this
  exact problem, and it proposes CFA (Continuous Frequency Activation): music is
  sustained tones, so a few frequency bins stay active and the per-bin activation
  function is "spiky". It binarises the spectrogram, which makes it
  **level-invariant** — the one property this pipeline lacks. They report 89.9%
  against 81.2% for machine learning on standard features.

  Ported faithfully and checked on signals where the answer is known — sustained
  tones 2.21, speech-like 0.77, noise 1.17, matching their documented failure mode
  for continuous noise — it still does not separate this corpus: the seven S01E06
  segments confirmed by ear score 0.94–1.13, and a passage of a man talking
  scores 1.11, above five of the seven. Episode medians are 0.74–0.78.

  The reason is the premise: this show's music is dense and broadband, so its
  activations spread across bins and the peakiness collapses, while speech with
  room tone and footsteps carries enough continuous activation to match. Worth
  knowing before anyone re-derives it.

  It did find one thing this pipeline misses, and it is the interesting part: a
  cluster at 20:44 in S02E05 with CFA ~2.0, `chromaSelf` 0.838 and level −44 dB.
  Music-like, and 6.8 dB below the level gate, so it is deliberately kept. A
  level-invariant measure is what would be needed to reach audio like that.

  The paper's other contribution is a negative one that agrees with the bullet
  above: they *deliberately excluded* 4 Hz modulation energy, on the grounds that
  it detects speech rather than music. It carries this pipeline's largest weight.
- **Music under dialogue is out of scope by design** and is left in place.
- **Detection is tuned on one show.** A second corpus would settle how much
  transfers.
- **Video cuts are keyframe-granular, and keep the input's container.**
  The picture cannot resume mid-GOP without re-encoding, which this pipeline does
  not do. Outward snapping can remove up to a GOP of extra scene; inward snapping
  can leave that much music, and when no keyframe lies inside a short cue it
  leaves the cue entirely. Sound sits within half an AAC frame (10.7 ms at
  48 kHz) of the picture at each splice. MKV/WebM video is exported at its
  original format through the lossless MP4 round-trip described above; MP4, MOV
  and M4V stay in their own format too. Tested on constant-frame-rate H.264/AAC
  and a small VP9/Opus WebM; variable frame rate is not validated. Only the first
  audio and first video track are kept — subtitles and extra audio tracks are
  dropped, as they were before video was cut. Audio-only MKV/WebM cannot be cut.
- **Analysis still reads a whole video into memory.** The export was changed to
  build its output from file slices, but `openAudioFile` reads the file to decode
  the audio, so a video large enough to exhaust the tab fails earlier than the
  export. Fixing that means range-reading the `moov` and feeding WebCodecs from
  slices, which is not written.
- **No cross-browser testing.** `showDirectoryPicker` is Chromium-only; the page
  falls back to individual downloads elsewhere.
- **Nothing is cached.** Every run re-decodes every file from scratch, so
  re-running a season re-decodes all 19 episodes. The phase-1 results are already
  structured-cloneable, so IndexedDB is the obvious fix.
- **The page and the CLI have not been compared sample for sample.** Both go
  through the same orchestration and the same cutter, so they should agree
  exactly — but that is an argument, not a measurement.

## Repo layout

```
README.md          this file
index.html         the page — at the repo root so that it publishes at /
main.js            page UI: file intake, results, auditions, export
pipeline.mjs       orchestration shared by the worker pool and the tests
worker.mjs         phase-1 browser worker: decode -> chroma / landmarks / features
cli.mjs            local CLI: directory scan, Node server, in-place cut + backup
cli-worker.mjs     worker_threads jobs for CLI analysis and cutting
style.css          page styles
src/               music-analysis: pure analysis, no I/O, no DOM, no Node
audio-decode/      encoded bytes -> AudioChunk stream, and lossless cutting
spike/             the original research code and CLIs (see spike/README.md)
test/              regression, video export, CLI server, and integration tests
scripts/           build-site.mjs — assembles _site/ for GitHub Pages
```

The project is *sleep filter*; the two packages underneath keep technical names,
because each describes what it does rather than what it is for.

`src/` has no idea what a container or a codec is. **Input is raw audio —
`Float32Array` — never an encoded file**, which is what lets it run unchanged in
Node, a Web Worker, or a page. `audio-decode` is the other half of that boundary.

`spike/` is kept as the reference implementation — the regression suite compares
against it — and as the source of the ground truth. It documents nine failure
modes found while building this, with measurements.

## Using the analysis directly

```js
import { EpisodeAnalyzer, Library } from 'music-analysis';

// phase 1 — one episode at a time, parallelisable across workers
const a = new EpisodeAnalyzer({ id: 'S01E01' });
for await (const chunk of decode(file)) a.addChunk(chunk);   // your decoder
const ep = a.finish();          // { id, duration, chroma, fingerprints, features }

// phase 2 — cheap, in-memory, cross-episode
const lib = new Library().add(ep);
const { candidates } = lib.discover();        // recurring assets, ranked
const assets = lib.refine(candidates);        // precise per-episode cut points
const music  = lib.segment(assets[0]);        // [{ id, segments: [{start,end,...}] }]
```

The chunk contract mirrors `WebCodecs.AudioData`, so a decoder hands data over
with almost no transformation:

```ts
interface AudioChunk {
  sampleRate: number;
  numberOfFrames: number;
  numberOfChannels: number;
  format: 'f32-planar' | 'f32';        // planar is the fast path
  data: Float32Array[] | Float32Array; // data[c] for planar
  timestamp?: number;                  // microseconds, from the source
}
```

Chunks rather than one buffer, because a 22-minute stereo file at 48 kHz is
~500 MB of float32 and that must never be materialised.

| export | purpose |
|---|---|
| `EpisodeAnalyzer` | streaming chunk → features (phase 1) |
| `Library` | discover / refine / segment across episodes (phase 2) |
| `segmentEpisode` | per-episode segmentation without a library |
| `computeChroma`, `profile`, `smooth` | chroma features |
| `fingerprint`, `discover` | landmark hashing and offset consensus |
| `computeFeatures`, `calibrate`, `scoreFrames`, `segment` | music segmentation |
| `refineAsset` | chroma refinement to precise cut points |
| `MonoResampler`, `toMonoAt`, `describeChunk` | raw-audio ingestion |
| `fft` / `makeFFT` / `realSpectrum` | shared DSP primitives |

Everything returned is plain data — `Float32Array`, `Map`, arrays, numbers — all
structured-cloneable, so results go to and from a worker or straight into
IndexedDB with no conversion step.
