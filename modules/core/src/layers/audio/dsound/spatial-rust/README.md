# DirectSound3D voices

Section 5.3, part `spatial`, off. Only [lib.rs](lib.rs) is compiled and hashed.
The central registry should use source `layers/audio/dsound/spatial-rust/lib.rs`,
target `layers/audio/dsound/spatial-rust/spatial.bytes.js` and name `SPATIAL`.
The two PIC builds supply `SPATIAL_32`, `SPATIAL_64` and `SOURCE_SHA256`. Use the usual
shared memory, `__memory_base` and `__table_base` imports. There is no provision for
data segments, a stack in linear memory, indirect calls or other imports.

## Ownership and calls

[createSpatial(run)](spatial.js) links once with rustModule. It returns `kernel` (the
original Wasm exports) and `layout` (numbers read from zero-argument exports). There is
no JS voice state, live-call adapter or automatic registration. Calls below are i32 in
and out. Sizes, IDs, address halves and bit patterns are unsigned. The result is signed.

* Obtain `bytes = state_bytes(devices, voices)` for a positive number of devices and
  a capacity of `voices` secondary buffers **per device**. The result must fit a positive
  i32. Reserve it once in the run, for example `run.place(bytes, { name: 'spat' })`.
  Pass the byte address divided by four as `word` (u32). Release the placement with
  `run.give(word * 4)` after the last user. Keep it at the same address for its lifetime.
* `init(word, bytes, devices, voices)` initializes the entire table, including every
  listener. Calling it again discards all state. One engine thread holds exclusive
  access. Device numbers run from 1 through devices. A primary always resolves to
  the same device listener, including before its first 3D call and after reacquisition.
  Voice numbers run from 1 through voices within that device. The owner chooses and
  retains these numbers. Do not reuse a number while any older reference can call it.
* Below, `D` stands for the three arguments `word, bytes, device` and `V` for
  `word, bytes, device, voice`. Supply the full state grant every time. The header
  checks layout version, place and dimensions. Each device has one LISTENER followed
  by its VOICE rows. The first SIZE bytes of either row are desired parameters,
  followed by SIZE active bytes. Voice rows also keep original and dry frequency,
  volume, pan, flags, format, length, identity and the independent direct-render phase.
  The Rust layout exports give sizes and offsets in bytes except for mixer word indices.
* `open_voice(V, hz, channels, code, frames, flags)` opens a vacant mono row at the
  original positive Hz with a positive whole frame count and DSBCAPS flags. Only
  MUTE (0x20000, DSBCAPS_MUTE3DATMAXDISTANCE) affects processing. Use the mixer BITS
  code, 8, 16, 24, 32 or 32 | FLOAT_SAMPLES. Buffer bytes must fit u32.
  `close_voice(V)` releases a row. `reset_device(D)` restores that listener's defaults
  only after all of its voices close. Neither operation affects other devices.
* A span is three arguments `lo, hi, grant`, an absolute little-endian **byte**
  address split low word first and a byte count. Both address halves zero denote
  null. A nonzero high word with zero low word is a real address on memory64.
  External spans may be unaligned. Keep each complete grant disjoint from state,
  contiguous, pinned and accessible through the call. The PCM input and output
  grants must be disjoint. The two outputs of a getter may overlap.
  The owner must resolve guest mappings, permissions, lifetime and physical aliases.
  Rust checks linear bounds and state exclusion including the unused grant suffix.
* Success is 0 except for state_bytes and render. INVALID is DSERR_INVALIDPARAM
  (0x80070057). BAD_STATE covers invalid identities, dimensions or records.
  BAD_RANGE covers illegal spans and forbidden overlaps. NEED_STATE, NEED_FIRST and NEED_SECOND
  identify the short grant in argument order, counting spans separately from state.
  Supply the required prefix and repeat the same call. UNSUPPORTED needs a visible
  stop and loss report from the owner. Negative answers leave state and outputs
  unchanged. Zero frames and exhausted one-shots validate the voice but need no PCM.

## DirectSound methods

Call `listener(D, slot, a, b, c, d, e, f, apply)` or
`buffer(V, slot, a, b, c, d, e, f, apply)`. Slot numbers include IUnknown's three
entries. The order and types follow [spatial.js](../spatial.js). Supply scalar
arguments in order from a, including floats as their f32 bits. Supply pointer
arguments as spans in a through c and d through f. Zero unused words. The last
argument always carries dwApply on setters, including SetAllParameters.

| Listener field | Get | Set | Value |
| --- | --- | --- | --- |
| AllParameters | 3 | 10 | DS3DLISTENER span |
| DistanceFactor | 4 | 11 | f32 |
| DopplerFactor | 5 | 12 | f32 |
| Orientation | 6 | 13 | front xyz, top xyz |
| Position | 7 | 14 | xyz |
| RolloffFactor | 8 | 15 | f32 |
| Velocity | 9 | 16 | xyz |

| Buffer field | Get | Set | Value |
| --- | --- | --- | --- |
| AllParameters | 3 | 12 | DS3DBUFFER span |
| ConeAngles | 4 | 13 | inside, outside u32 |
| ConeOrientation | 5 | 14 | xyz |
| ConeOutsideVolume | 6 | 15 | signed hundredths of dB |
| MaxDistance | 7 | 16 | f32 |
| MinDistance | 8 | 17 | f32 |
| Mode | 9 | 18 | u32 |
| Position | 10 | 19 | xyz |
| Velocity | 11 | 20 | xyz |

Getters need four bytes per scalar or twelve per vector. Orientation requires
both vectors. ConeAngles needs at least one of the two pointers. Both AllParameters
calls require dwSize = 64 at byte 0. A readable wrong size fails before the body is
needed. The layout exports and gate cover all remaining offsets. Both records start
at the origin with zero velocity. The listener faces +Z with +Y up, all factors 1.
The buffer has a +Z cone, both angles 360 degrees, outside volume 0, distances
1 and 1e9, normal mode, dry level and pan 0.

The JS reference ignores dwApply. Getters here likewise see every successful change
at once. Orientation rejects NaN components and zero cross products using the JS
double calculation. Unsigned angles over 360 and modes over 2 fail. Other unusual
values remain readable, including reversed cones, signed zero, nonfinite positions
and out-of-range factors. Signalling float NaNs are quieted on storage.

GetOrientation and GetConeAngles validate both supplied grants before writing.
They write front then top, or inside then outside. The second write wins on shared
bytes, including identical pointers and unaligned partial overlaps. Intersecting
grant suffixes are also valid. A short second grant leaves the first output intact.

Sound uses the active records. Apply 1 changes only desired fields. Other values
apply those fields to both records immediately. A later immediate write supersedes
a pending write to that field alone. Listener slot 17 (CommitDeferredSettings)
validates every occupied row of that device before promoting the listener and all
its live buffers together. A repeated commit has the same bytes and answer. It
does not rewind PCM. The transaction is exclusive to the engine thread.

`control(V, slot, value, hi, grant)` covers the dry IDirectSoundBuffer controls
after the seam checks capabilities. Slots 6, 7 and 8 get volume, pan and frequency
into a four-byte span. Slots 15, 16 and 17 set them by value. Signed level clamps
to [-10000, 0] and pan to [-10000, 10000]. Zero frequency restores the original.
GetFrequency always reports the dry setting. There is no cached projection to
invalidate. Every projection and render uses the latest active pair and dry controls.

## Stereo and rate

`project(V, slotSpan)` takes a private image of ENGINE_WORDS words from
[table.js](../../output/table.js). CHANNELS must be 1 and BITS must match the voice.
It changes only RATE, GAIN, LEFT_CUT and RIGHT_CUT. Publish through the engine's
seqlock writer. Never point project at a slot concurrently read by the device.
Both the real mixer and the direct renderer duplicate mono to stereo and multiply
each side by `(GAIN / 65536) * (1 - CUT / 65536)`. Cuts encode the fraction lost.
All three multipliers are rounded to the nearest fixed-point unit.

These are explicit modeling choices for the new sound. The six Microsoft Learn
references are in [spatial.itest.js](spatial.itest.js).

* Mode 0 uses source minus listener and a normalized right axis, top cross front.
  Mode 1 treats the source as already head relative, using +X right and ignoring
  listener position, axes and velocity. Listener factors still apply. Mode 2
  bypasses all spatial changes. Coincident points have no cone loss, pan or shift.
* Take the signed projection of the unit ray onto right, clamped to [-1, 1].
  Reduce the opposite side linearly by its magnitude. Keep the near side whole.
  Multiply each side by its dry pan keep. Dry pan attenuates only the far side.
  Dry volume and pan use amplitude `10^(hundredths / 2000)`, silent at -10000.
* Clamp distance between minimum and maximum. Multiply gain by
  `(minimum / clampedDistance)^rolloff`. Rolloff 0 gives unity. The default
  halves amplitude per doubling. With MUTE, distance at or beyond maximum is
  silent and the phase continues. Distances share the scene unit. The distance
  factor expresses metres per unit and cancels in the ratio.
* Use the angle of the cone axis to the reverse ray. Inside and outside angles
  are full apertures. Interpolate attenuation linearly in hundredths of dB between
  half angles. Equal or reversed limits step just beyond the inner boundary.
  Clamp outside volume to [-10000, 0]. A zero cone axis is omnidirectional.
* Multiply dry Hz by `(343 + observer) / (343 + emitter)`. Both speeds are
  projections onto the listener-to-source ray times distance and Doppler factors.
  Clamp each to 99% of 343 m/s in either direction. Round to integer Hz and
  saturate to [1, 4294967295]. Velocity does not integrate position.
* Compute in f64. Nonfinite vector components become zero for sound. A degenerate
  listener basis uses +X. Nonfinite factors default to 1. Nonpositive distance
  factor and minimum default to 1. Rolloff and Doppler clamp to [0, 10].
  Nonfinite maximum defaults to 1e9 and maximum is raised to at least minimum.
  Scalar series with range reduction implement exp, log and angle without imports.
  Very small gains round to zero. Boundary rounding may differ from host libm.

`render(V, sourceSpan, outputSpan, count, outputHz, looping)` reads the whole mono
buffer in place. PCM is little-endian unsigned 8, signed 16/24/32 or float32.
Nonfinite float samples become zero. Supply room for count interleaved stereo f32
frames (8 bytes each), a positive output rate and looping 0 or 1. The result is
frames written. One-shots hold the last sample for interpolation and leave the
unused suffix untouched. Loops interpolate into the first frame and can cross
multiple laps per output frame. `seek(V, frame)` selects a zero-based source frame
and clears the fractional phase. A whole frame and f64 fraction persist across
calls. Changes take effect at the next block boundary with no gain ramp or phase
reset. Splitting a block with unchanged bindings and settings follows the same
sample sequence. Render owns only this direct path's cursor. A projected voice
uses the output device's cursor and interpolation instead. Do not apply both.

## Gate

Generate both builds centrally before running the separate spatial.itest.js gate.
It also needs the existing mix.bytes.js. It uses real Cellar memory32 and memory64,
128 MiB hot per run and a sparse 4 GiB reservation on the wide run. The state and
bindings sit above 4 GiB there, with low guards and separate boundary-straddling
reads and writes. The gate compares seeded calls with spatial.js, dry controls
with buffers.js, physical examples with independent expectations and synthetic
PCM with the actual mix-rust device through an engine slot. The paired getters
use every byte displacement that overlaps, at defaults, while deferred and after
commit. The mixer case checks all published slot words and samples after separate
listener and frequency changes. The gate also checks refusal bytes, retry, phase,
isolated commits and repeated commit. No audio hardware,
network, musical material or Windows capture is involved.

## НЕ НАПИСАНО

* Central registry and generated bytes, activation, reporting and production
  calls from COM. The seam still owns identity, capabilities, primary lifetime,
  duplicate buffers, gain and retuning. Integration must assign stable device
  and voice numbers, pin spans, handle guest faults and refusal codes, and
  replace the old state and disabled-3D divergence together.
* Production publication to the mirror and queue paths. The current feed in
  audio/module.js caches ordinary volume and pan only. Wake affected buffers
  on listener changes and commits, project on attach and changes including dry
  frequency, and publish all four words together without overwriting slot
  commands. Use effective Hz for playback clocks, cursor extrapolation, queue
  retuning and notifications while preserving dry getters. The test publishes
  a private slot image with the actual seqlock. No production mixer code changed.
* No streaming refill, guest lock handling or effects chain in render. The caller
  supplies complete contiguous PCM, including any effects already applied.
  Legacy non-mono 3D sources and other PCM widths return UNSUPPORTED. No HRTF,
  speaker configuration, environmental acoustics, native Windows comparison,
  fidelity guarantee or performance measurement.
