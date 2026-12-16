# audio-decode

Encoded audio → `AudioChunk` stream. The other half of the boundary
[`music-analysis`](../README.md) deliberately does not cross.

WebCodecs decodes but **does not demux**, so this package supplies the missing
half: a pure-JS ISO-BMFF parser plus a decode driver with backpressure.

```js
import { openAudioFile } from 'audio-decode';

const { info, chunks, backend } = await openAudioFile(file);
console.log(info.codec, info.sampleRate, info.duration);

for await (const chunk of chunks()) analysis.addChunk(chunk);
```

`info` is available before you start streaming, so you can size buffers up front.

## Backends

| | when | what it covers |
|---|---|---|
| **`webcodecs`** | `AudioDecoder` exists and the container is MP4, FLAC, MP3, WAV/AIFF, Matroska or WebM | non-fragmented MP4/M4A/MOV, native FLAC, MPEG audio, PCM, and EBML. **No external binary, no install.** |
| **`ffmpeg`** | Node, or anything the built-in path refuses | every other container/codec: Ogg, AVI, fragmented MP4, AC-3, … |

Selection is automatic. `opts.backend` forces one (`'webcodecs'` throws rather
than silently degrading if it cannot work); `opts.forceFfmpeg` skips the built-in
path.

The point of the built-in path is that the common case — an `.m4a`/`.mp4` with
AAC — needs no 30 MB ffmpeg.wasm download and no cross-origin-isolation headers.

## Matroska / WebM

EBML is the one container family not parsed here by hand. Variable-length
integers, a nested element tree, block lacing and per-codec `CodecPrivate`, plus
the codec delay and seek pre-roll that a naive parser gets subtly wrong on Opus,
add up to a much larger job than the ISO-BMFF parser. So
[`mediabunny`](https://mediabunny.dev) does it: one self-contained ESM file
vendored under `vendor/mediabunny/` (692 KB, 177 KB gzipped, MPL-2.0 — see the
README there), imported **lazily** on the first EBML file, so an MP4 run never
fetches it.

Decoding is still WebCodecs, exactly as in `webcodecs.mjs`; the one exception is
PCM, which the bundle decodes itself and which therefore also works under Node
(that is what makes `test/matroska.mjs` hermetic). A native PCM path reports
`backend: 'pcm'`; everything else reports `'webcodecs'`.

### AAC, and why `canDecode()` is not the last word

Matroska stores AAC's `AudioSpecificConfig` in `CodecPrivate`, and the codec
string is derived from it: object type 2 gives `mp4a.40.2`, but 5 (SBR) gives
`mp4a.40.5` and 29 (PS) gives `mp4a.40.29`. Chromium's WebCodecs validation
rejects those two profile strings — and rejects AAC with no `description` at all
— even though its AAC decoder handles SBR and PS. `canDecode()` therefore says
no for a track that would decode perfectly well.

So a refusal is treated as the start of a question, not the end of one. The
config is restated (keep the real `description`, call it `mp4a.40.2`; or
synthesise the two-byte AAC-LC header from the sample rate and channel count when
`CodecPrivate` is missing) and each candidate is put to
`AudioDecoder.isConfigSupported()`. The first accepted one wins, and its packets
are then driven through this package's own WebCodecs path — the same one MP4
uses — because mediabunny's sink declines a config its own check rejected.

Nothing is assumed: if no candidate is accepted, the error says what was refused
rather than blaming the codec:

```
cannot read this file: its matroska track holds "aac", which this browser cannot
decode, and this environment has no fallback decoder (the ffmpeg path is
Node-only). — config mp4a.40.29, 2 ch, 22050 Hz, description 5 bytes;
AudioSpecificConfig object type 29; isConfigSupported false
```

A track whose codec this environment cannot decode — AC-3 in Firefox, say — is
reported by name rather than as an unreadable container:

```
cannot read this file: its matroska track holds "ac-3", which this browser
cannot decode, and this environment has no fallback decoder (the ffmpeg path is
Node-only).
```

## The output contract

Exactly what `music-analysis` consumes, mirroring `WebCodecs.AudioData`:

```ts
interface AudioChunk {
  sampleRate: number;
  numberOfFrames: number;
  numberOfChannels: number;
  format: 'f32-planar' | 'f32';
  data: Float32Array[] | Float32Array;
  timestamp: number;            // microseconds
}
```

Output is at the **source's native rate** unless you request otherwise via
`opts.sampleRate`/`opts.channels` (honoured by the ffmpeg backend, which can
resample; the WebCodecs path cannot, and `music-analysis` resamples internally
anyway).

## Lossless cutting

Because the demuxer already parses the full sample table, removing music is just
*selecting samples by timestamp and re-muxing* — no decode, no re-encode, no
generation loss.

```js
import { cutAudio, rangesFromSegments } from 'audio-decode';

const { bytes, info } = cutAudio(sourceBytes, rangesFromSegments(segments), {
  mode: 'remove',        // 'remove' strips the ranges; 'keep' extracts only them
});
info.removedSeconds;     // 12.011  (asked for 12.000)
info.snapSeconds;        // 0.011   (frame-boundary snap)
info.outputSeconds;      // 1346.288
```

`bytes` is a new MP4 with the same codec, rate and channels. Granularity is one
AAC frame (1024 samples ≈ 21 ms at 48 kHz), and the real removed span is reported
so the snap is visible rather than silent.

The muxer is ~150 lines, and one decision keeps it that small: the source's
`stsd` (SampleDescription) is copied **verbatim**, so the decoder configuration
is preserved byte-for-byte rather than re-serialising `esds`.

### The edit list is not optional

AAC carries encoder priming, and the source MP4 declares how much to trim in an
`edts`/`elst` box (`media_time = 2048` on the reference corpus). Omitting it from
a re-muxed file means the decoder no longer trims, so the output decodes shifted
by the priming delay — measured with the original otherwise-identical audio
differing by up to **0.86** (near full scale). `cutAudio` re-emits it, and drops
it when the cut removed the original first sample (the new head carries no
encoder delay).

### Video

A video track is cut with the same idea and one extra rule: the picture can only
resume on a sync sample. `cutVideo` therefore moves every edge to a keyframe
before building the tables.

```js
import { cutVideo, cutMp4File } from 'audio-decode';

const { bytes, info } = cutVideo(sourceBytes, [[120, 132]], {
  snap: 'out',            // 'out' removes a little extra scene (default)
                          // 'in'  keeps a little extra music
});
info.expandedRanges;      // [[118.4, 133.6]] — where the keyframes were
info.snapAdjustSeconds;   // +1.9 — how much extra the snap took
info.audioBoundaryErrorSeconds; // 0.0107 — worst splice offset

// For a File/Blob: reads only moov, returns a Blob of file slices.
const { out, info } = await cutMp4File(file, ranges, { snap: 'out' });
```

The sample bytes are copied, never decoded. What has to be rebuilt for video is
what audio did not need:

- `stss` — without it every frame claims to be a keyframe, and seeking breaks.
  The list is remapped to the surviving frames.
- `ctts` — B-frame composition offsets are carried through unchanged rather than
  re-derived, so the display pattern cannot drift.
- `tkhd` matrix and display size, and a per-track `elst` for the composition
  offset.
- The audio and video timelines are cut against the **same** expanded ranges.
  The frame count for each span comes from the cumulative rounded output
  position, so the splice offset is bounded by half an AAC frame (10.7 ms at
  48 kHz) and does not walk forward as cuts are added.

`cutMp4File` reads only the `moov` box and returns a Blob whose parts are slices
of the input file, so the `mdat` is never materialised. `cutVideo` is the
byte-array path, used by tests and callers that already have the file in memory.

**Matroska/WebM video keeps its container** through a lossless round-trip: the
vendored mediabunny `Conversion` copies the encoded packets into an MP4, the MP4
cutter produces the cut, and a second `Conversion` writes MKV or WebM again.
`remuxMedia(blob, 'mp4'|'mkv'|'webm'|'mov')` is the helper; it uses
`copy: { mode: 'forced' }`, so an un-copyable codec is an error rather than a
silent transcode or dropped track. MOV input is cut as MP4 and remuxed back to
QuickTime for the same reason. The intermediate MP4 is buffered in memory;
episode-sized files are fine, multi-gigabyte video would need a disk-backed
target.

Verified in `test/video.mjs` by decoding both files and comparing **per-frame
hashes**: the output's frames are the source's own frames with the removed span
absent. It also asserts that every kept span starts on a sync sample, that the
composition offsets survive, that the output decodes without an error, and that
the audio splice is within half a frame of the picture.

### Verified losslessness

`test/cut.mjs` does not stop at durations. It decodes the original and the cut
file and compares samples directly, at the **native** rate:

```
audio BEFORE the cut is bit-identical (max diff 0, 14,394,688 frames)
audio AFTER  the cut is bit-identical (max diff 0, 50,215,488 frames)
  windows at +5s, +30s, +120s, +600s past the splice: max diff 0
```

Only a ~0.1 s guard either side of the splice is excluded, covering the AAC MDCT
overlap at the seam.

Comparing at a *resampled* rate instead produces differences around 0.2 that are
entirely an artefact of ffmpeg's resampler filter differing across the splice —
the codec-domain content is untouched. Worth knowing before trusting that
measurement.

## What the demuxer parses

`moov` → `trak` → `mdia` → `minf` → `stbl`, and from there `stsd` (codec +
`esds` → AudioSpecificConfig), `stts`, `stsc`, `stsz`, `stco`/`co64`. For video
it also parses `ctts` (composition offsets), `stss` (sync samples), `tkhd`
(display size and matrix) and `edts`/`elst` (`media_time` and the visible
duration). It emits per-sample byte offsets, decode and presentation timestamps,
and a sync flag.

`esds` nesting is the subtle part: **ES_Descriptor contains
DecoderConfigDescriptor, which contains DecoderSpecificInfo**. Skipping to the
end of a descriptor's body after reading its header — the obvious way to write
the loop — skips the nested descriptors and yields no codec config at all. AAC
cannot be configured without its AudioSpecificConfig, so that bug is silent
until decode fails.

Fragmented MP4 (`mvex`/`moof`) is detected and reported rather than mangled.

## Testing

```bash
npm test                 # demuxer vs ffprobe + decode-path + video-cut checks
npm run test:demux       # demuxer over every file in the corpus
npm run test:video       # generated H.264/AAC fixtures, no corpus needed
```

`test/demux.mjs` validates the parser against **ffprobe as an independent
reference**: codec, sample rate, channels, duration, sample count, offset bounds,
timestamp monotonicity. Sample counts match exactly on the reference corpus
(63,671 vs 63,671).

`test/decode.mjs` checks backend selection, and that streamed output matches an
independent whole-file decode sample-for-sample (max diff 0.0).

Both skip cleanly when the corpus or ffmpeg is absent.

## Limitations

- **Cutting covers MP4, FLAC and MP3, and video in MP4/MOV and MKV/WebM.**
  MP4 and FLAC are genuinely lossless — whole samples are dropped and the rest
  re-muxed untouched. MP3 is frame-spliced, so the first frame after a cut can
  reference bit-reservoir bytes that are gone: a few milliseconds, and inherent
  to cutting MP3 without re-encoding. Fragmented MP4 is refused. MKV/WebM video
  goes through a lossless MP4 round-trip using mediabunny's `Conversion`; a codec
  that cannot be copied is refused by name.
- **Video must cut on keyframes.** A mid-GOP edge would need the boundary frames
  re-encoded, which this package does not do. `snap: 'out'` removes extra scene
  up to one GOP, `snap: 'in'` keeps extra music (and keeps the whole cue when no
  keyframe falls inside it). Encrypted or unrecognised video sample entries are
  refused rather than copied blindly.
- **Edit lists are modelled only at the head.** Audio keeps the priming trim when
  the head survives and drops it when the head is cut. Video keeps its
  composition offset as one edit entry. Multi-entry, empty-edit and sub-frame edit
  lists are not decomposed.
- **Non-fragmented MP4 only** for the built-in path; everything else falls back.
- **`udta` is copied verbatim for audio, so a `chpl` chapter list would be
  wrong.** Tags survive a cut intact, but chapter timestamps describe the original
  timeline and are not remapped. A video cut drops `chpl` outright instead. No
  source seen so far carries chapters.
- **The byte-array cut path reads the whole file.** `cutMp4File` avoids that for
  video by reading only `moov` and slicing the input Blob, but the analysis path
  (`openAudioFile`) still reads the file to decode its audio.
- **ffmpeg backend is Node-only.** A browser needing a container the built-in
  path cannot handle would need ffmpeg.wasm wired in as a third backend — the
  selection logic has a place for it, but it is not implemented.
- **Opus/FLAC/ALAC in MP4** are detected and reported, but only AAC has been
  validated end-to-end.
- **An MKV with several audio tracks** takes the primary one (mediabunny's
  `getPrimaryAudioTrack`); there is no track picker.
- **Audio-only Matroska and WebM cannot be cut**, only read: the audio cutter
  has no round-trip path. `cutAudio` refuses them by name instead of failing
  obscurely; video MKV/WebM is handled by `cutMp4File` + `remuxMedia` in the
  pipeline.
