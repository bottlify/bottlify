# DirectSound standard effects

Section 5.4, decision A264, part `effects`, off. This directory has no live importer.
The central entry for PARTS.effects has source `layers/audio/dsound/effects-rust/lib.rs`,
target `layers/audio/dsound/effects-rust/effects.bytes.js` and name `EFFECTS`.
Only lib.rs is compiled and hashed. The generated module supplies EFFECTS_32,
EFFECTS_64 and SOURCE_SHA256. Both PIC builds use the run's shared memory and the usual
zero __memory_base and __table_base. No data segments, linear stack, indirect calls,
other imports or dependencies are provisioned.

[createEffects(run)](effects.js) links once per thread. It returns the original Wasm
exports as `kernel` and a frozen `layout` of numbers from zero-argument exports. JS holds
no voice, parameters, coefficient tables or history. All calls below take i32 words
except the last two f32 arguments of render. Results are signed i32. Lengths, addresses,
counts, flags and IDs are unsigned. The owner must reject values too wide for those words.

## Ownership and sizing

One exclusive writer per voice throughout a call, including reads of its bindings.
A span means three arguments `lo, hi, grant`. The first two are the absolute byte address
in little-endian halves. The third is the whole accessible byte length. Only both halves
zero mean null. Unaligned guest buffers work. Pin each complete contiguous span. The owner
resolves mappings, permissions, physical aliases and lifetime. Rust checks linear bounds
and overlaps including grant suffixes. No external span can intersect the voice grant.
The two read-only media type records can overlap. Simultaneous media outputs may overlap
and are written in argument order, like [the COM reference](../effects.js).

1. Resolve the chain in SetFX order as one byte per kind, including duplicates. The IDs
   are one plus the index in STANDARD_EFFECTS. An empty chain takes a null list of size 0.
2. Ask `state_bytes(rate, channels, listSpan, count)`. This is HEADER plus the sum of
   `stage_bytes(kind, rate, channels)`, including maximum delay space for every subsequent
   setting. The result must fit a positive i32. Reserve once with
   `run.place(bytes, { name: 'effect' })`. Keep the absolute byte address divided by
   four as a u32 word number. A voice can start above 4 GiB.
3. Call `init(word, bytes, rate, channels, bits, frames, listSpan, count, typed)`.
   Positive source Hz and whole frames, one or two channels, interleaved little-endian
   unsigned PCM8, signed PCM16 or IEEE float32. Bits 32 always denotes float here.
   The source's total bytes must fit u32. Use typed 1 for the voice's already negotiated
   input and output types, 0 to start with both unset for each DMO. Success clears the
   whole grant, installs defaults and leaves playback paused at zero. Reinitialization
   retires all prior identities and histories. The list is no longer needed.
4. Below, V means `word, bytes` with that full grant. S means `word, bytes, index`
   with a one-based chain position. Keep the placement and numbers stable while owned.
   The COM owner must prevent calls through retired references. Give the placement back
   with `run.give(word * 4)` after all users finish.

Offsets in layout are bytes. HEADER includes version, placement and dimension checks,
RATE, FORMAT, FRAMES, COUNT, CURSOR, PLAYING and LOOPING. FORMAT packs bits, channels,
block bytes in 8, 8, 16 bits respectively. Stages follow at HEADER in STRIDE steps.
Each has KIND, length, INPUT and OUTPUT (each rate and packed format), PRESET, QUALITY,
BYPASS, an identity check and PARAMS in exact guest order. HISTORY begins the resettable
part with write head, line length, PHASE in turns times Hz, COEFF scratch and CHANNEL
storage. Each channel has six double slots then its own f64 delay lines. For rate R,
a line has two guard samples plus floor(R times maximum seconds). Chorus reserves 40 ms,
flanger 8 ms, echo 2 s and compressor 4 ms. Reverbs use 50 ms lines, six for Waves
and fourteen for I3DL2 including eight consecutive lengths for the predelay.
No allocation or buffer growth occurs during processing.

## Controls and responses

The parameter and media slot numbers include IUnknown. Scalar slots take the value
in lo and zero hi and grant. Use zero for unused arguments.

* `parameters(S, slot, span)` implements SetAllParameters (3), GetAllParameters (4),
  I3DL2 SetPreset (5), GetPreset (6), SetQuality (7) and GetQuality (8).
  `parameter_bytes(kind)` gives the exact structure size. All fields are four bytes
  in [STANDARD_EFFECTS](../effects.js) order. LONG is signed and DWORD is unsigned.
  Float comparisons widen the stored f32 to f64 and include the reference's 1e-6
  allowance. NaN and infinity fail. Presets 0 through 29 replace all twelve fields.
  Preset 17 sets lReverb to 2217. Internal checks accept that value only with ID 17
  and the exact twelve preset words. SetAllParameters always requires lReverb in
  [-10000, 2000], even when given the bytes just returned by GetAllParameters.
  A successful manual write leaves the last preset ID and quality in place.
  Quality starts at 2 and accepts 0 through 3. Scalar outputs need four bytes.
  Getters immediately report accepted snapshots. Writes leave sample history intact.
  Render derives coefficients from the snapshot once per block after all checks.
* `set_type(S, slot, stream, flags, typeSpan, waveGrant, pointerSize)` handles
  SetInputType (8) and SetOutputType (9). Stream is 0. CLEAR (2) wins over TEST_ONLY (1).
  Use the guest pointer width 4 or 8. DMO_MEDIA_TYPE is 72 or 88 bytes, cbFormat at
  64 or 72 and pbFormat at 68 or 80. The pointed WAVEFORMATEX needs 16 bytes.
  waveGrant covers the address read from pbFormat. Audio, subtype, tag, channels,
  rate and bits follow the JS checks. Output must equal input including block size.
  Like JS, input changes leave the previous output type in place. Committing a changed
  side clears that stage's histories. A proposal alone changes nothing. Rendering
  requires both sides of every stage to match the voice, including a tight frame size.
  This catches stale output and bad block sizes that negotiation alone accepts.
* `media(S, slot, stream, firstSpan, secondSpan, thirdSpan)` takes the remaining
  IMediaObject slots 3 through 23. The stream count, flags, block size, zero lookahead,
  alignment 1 and input status use DWORD spans in signature order. Flush (16) and
  Discontinuity (17) clear this stage only. Allocate, Free and Lock succeed without
  changing storage. Type enumeration returns DMO_E_NO_MORE_ITEMS. Current type returns
  DMO_E_TYPE_NOT_SET or E_NOTIMPL. Max latency, streaming ProcessInput/Output and
  Clone (private slot 24) return E_NOTIMPL. In-place GetLatency (private slot 25)
  writes eight zero bytes even for compressor lookahead, matching JS. Invalid required
  output pointers return E_POINTER here. Guest access faults remain the owner's concern.
* `bypass(S, value)` takes 1 to skip the stage and freeze its history, 0 to resume.
  A zero wet mix instead keeps recording input for later parameter changes.

Success is 0 except for size queries and render. Negative results leave every byte
unchanged. INVALID, POINTER, STREAM, NOT_SET, REJECTED and NOT_IMPL carry the HRESULTs
in the reference. BAD_STATE covers invalid records, versions or identities. BAD_RANGE
covers invalid bounds, overflow and forbidden aliases. NEED_STATE means a short state
grant. NEED_FIRST, NEED_SECOND and NEED_THIRD identify the short span in argument order,
including the nested wave as second. Supply the missing bytes and repeat the unchanged
call. UNSUPPORTED needs a visible stop and loss report from the owner. There is no
fallback. Structural validation covers the full chain before any stage is advanced.
Delay contents are signal data, never addresses. Nonfinite history reads become zero.

## Playback order

`control(V, command, value)` acts on the source timeline. PLAY takes looping 0 or 1.
Play while running only updates looping. PAUSE with 0 freezes the cursor and all stages.
Play resumes a pause. A completed one-shot holds CURSOR at FRAMES so a later Play
restarts at zero with fresh history. SEEK selects a frame below FRAMES and clears all
stages even at the same position. DISCONTINUITY with 0 clears histories at the current
position. RESET with 0 also pauses, disables looping and rewinds. These operations
preserve parameters, bypass and negotiated types.

`render(V, sourceSpan, destinationSpan, count, flags, distance, minimum)` returns
source frames produced. Supply the entire dry ring starting at its physical frame zero.
The output is contiguous, in the source format or interleaved f32 with FLOAT_OUT (2).
It needs space for the actual frame count. A one-shot stops at its end and leaves the
suffix untouched. Loops can cross any number of laps. Zero count, pause and exhaustion
need no PCM. Keep source and destination grants disjoint. Only a nonlooping render at
cursor zero with identical starts and sample widths permits in-place processing.
Use this on a private copy for in-place DMO work. Never overwrite the program's ring.

TAIL (1) takes a null source span, advances the whole chain on zeros and holds CURSOR.
It works after exhaustion, can be segmented and can be combined with FLOAT_OUT. The
owner decides the duration. A 100% feedback echo can continue indefinitely. Pause also
freezes tails. Supply two zeros for ordinary playback. For active mono 3D supply finite
nonnegative distance and positive minimum in the same scene units. Only I3DL2's wet
path uses their ratio. Spatial gain, cone, pan, pitch and resampling remain downstream.

The consumer must call once per sequence of newly consumed source frames. Unlock only
publishes dry data. Play does no DSP. Read from CURSOR, process stages in SetFX order,
then resample the resulting frames, apply spatial and ordinary voice controls and mix.
Keep any interpolation lookahead until consumed. Never run the chain twice for a reused
frame or skip input frames on a faster voice. Split at control changes and underruns.
The gate passes a wrapped mono sequence through the actual spatial renderer before
checking its Doppler rate and stereo gains.

## Model choices

The Microsoft Learn references supplied for this work are listed in
[effects.itest.js](effects.itest.js). The JS source defines the layouts, defaults,
limits and preset values. The following DSP choices specify this implementation.
They are not assertions about the private Windows algorithms.

* PCM decodes by subtracting 128 for bytes and dividing by 128 or 32768. Nonfinite
  float input is silence for arithmetic. An entirely dry or bypassed float chain
  preserves raw bits including signed zero and NaN payloads. Stage values remain f64
  without clipping. Integer output rounds nearest, ties away from zero, then saturates.
  Float output rounds to f32 without limiting to unit amplitude. Extreme gains may
  overflow the target float range. Series with argument reduction supply sine, log
  and exponential. Frequencies used for filter design stop at 0.49 times source Hz.
* Gargle starts at unity. Triangle falls to zero halfway and rises again. Square
  passes the first half. Both channels share the phase clock.
* Chorus and flanger use a fractional delay of base milliseconds times
  `1 + depth/100 * wave`. The triangle or sine starts at zero rising. Right phase
  is (phase code minus 2) quarter turns. Both use linear interpolation and linear
  wet/dry weights. A zero-delay tap sees the current dry input. Feedback writes
  input plus signed feedback times the tap. Echo uses the same interpolation with
  at least one frame. Pan delay crosses input and feedback on every reflection,
  using the receiving side's delay. Mono uses left delay.
* Distortion uses a one-pole prefilter, the odd curve
  `x * (1 + drive) / (1 + drive * abs(x))` with drive 0.3 times edge, then a
  unity-peak band-pass biquad with Q equal to centre divided by bandwidth and
  the specified dB gain. ParamEq is a peaking biquad with gain factor
  `10^(gain/40)` and alpha equal to sine of centre angle times
  `sinh(ln(2) * bandwidth / 24)` for semitones. Zero dB passes exactly.
* Compressor uses independent peak envelopes. Attack and release are one-pole time
  constants on absolute amplitude. Above threshold multiply by
  `(envelope / threshold)^(1/ratio - 1)`. Apply makeup gain to a linearly interpolated
  predelayed sample. No knee, linking or automatic latency compensation.
* Both reverbs use four parallel feedback lines and two all-pass diffusers per
  channel. Line i uses (23 + 6.1i) ms times (1 - 0.0035 times density), i from 0.
  Delays round to the nearest frame, at least one in feedback lines. Split feedback
  by a one-pole low-pass at HF reference. Each band uses amplitude
  `10^(-3 * lineSeconds / decaySeconds)`, with HF decay scaled by the supplied ratio.
  Diffusers use 4.73 and 1.91 ms. Quality selects the mean of the first quality + 1
  lines while all four continue updating.
* I3DL2 keeps the dry input, shelves the room input by RoomHF and adds an early tap
  at ReflectionsDelay and a diffuse field starting ReverbDelay later. Room, reflections
  and reverb use hundredths of dB. Wet gain divides by
  `1 + rolloff * (max(1, distance/minimum) - 1)`. Diffuser gain is 0.007 times
  diffusion, bypassing at zero. Waves applies input gain to both paths, adds the
  delayed field at ReverbMix gain (silent at -96 dB), and uses all lines, 100% density,
  5 kHz reference and 0.63 diffusion gain. Neither models a measured room.

## Gate

The separate effects.itest.js gate needs centrally generated effects and spatial bytes.
It uses one Cellar run per width with 128 MiB hot and a sparse 4 GiB reservation on
memory64. State and spans are above 4 GiB there, with a low guard, a zero low word and
unaligned reads and writes across the boundary. It compares seeded HRESULTs and guest
bytes with registered COM objects, and checks synthetic samples, refusal and retry,
full history equality, changing settings, wrap, channel isolation, chain order and tails.
No browser, audio device, downloaded material or Windows capture is required.

## НЕ НАПИСАНО

* Central registration, generated bytes, build inspection and gate execution remain
  with integration. No runtime switch, COM binding, reporting or mixer edits here.
  The live seam still preprocesses Unlock spans and the whole buffer on Play. A264
  remains in effect there. Replace that scheduling and the old standard-effect state
  together when enabling the part. Keep guest-defined DMOs under their COM owner.
* No cross-thread command publication, streaming refill, underrun policy, automatic
  tail cutoff, resampler lookahead storage, guest pointer fault translation or device
  lifetime management here. Bind the consumer to actual source consumption, including
  skipped frames, pauses, explicit seeks and active 3D settings. The kernel requires
  exclusive access and applies parameter changes at call boundaries without smoothing.
* No additional media formats, allocated current-type copies, streaming DMO buffers
  or cloning. No comparison to native Windows captures or performance measurement.
