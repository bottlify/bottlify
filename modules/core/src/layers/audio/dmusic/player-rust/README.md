# DirectMusic wave player

Section 5.5, part `player`, off. Central registration uses source
`layers/audio/dmusic/player-rust/lib.rs`, target
`layers/audio/dmusic/player-rust/player.bytes.js`, name `PLAYER`.
Only [lib.rs](lib.rs) is compiled and hashed. The two shared PIC builds supply
PLAYER_32, PLAYER_64 and SOURCE_SHA256. Use the usual memory, __memory_base and
__table_base imports. No data segments, indirect calls, other imports or linear
stack are provisioned.

[createPlayerKernel(run)](player.js) links once per thread. It returns frozen
numeric `layout` from zero-argument exports and `kernel`, the original exports.
There is no JS adapter on the call path. The reference is [player.js](../player.js).
[objects.js](../objects.js) supplies the program, scheduling options and holds.

## Memory and identity

All offsets and sizes are bytes. A span is `lo, hi, grant`, the absolute byte
address split into two unsigned i32 halves, low first, and a u32 byte count.
This applies to the player itself, the descriptor list, every sample range and the
command output. Only both halves zero mean null. Unaligned accesses work. Keep
each full grant contiguous, mapped, pinned and stable. One engine writer owns the
player, including the intervals between a request and its replies. Rust checks
linear bounds, lengths and overlaps. The owner resolves permissions, physical
aliases and lifetime.

* Ask `state_bytes(voices, items)` for HEADER + voices × VOICE + items × ITEM.
  Items is the total across simultaneous voices. A positive signed i32 result is
  sufficient. Reserve that many bytes with `run.place(bytes, { name: 'player' })`.
  Below P denotes this span. Call `init(P, observer)` once. Reinitialization clears
  the whole grant and forgets prior identities without cleanup. Give the placement
  back after the last user. Reserve a separate reusable COMMAND-byte output O.
* Neither O nor any program or PCM grant can overlap P. O cannot overlap the
  input list on start or any retained sample range, including unused grant
  suffixes. Read-only inputs may share bytes. The descriptor list is borrowed
  only for start. Keep PCM live until its release or teardown. No sample bytes
  move into the player. The mixer consumes them at their original address.
* IDs are u32, chosen by the creating owner. Voice and open track IDs are nonzero
  and unique among live instances in the player. Zero state, segment, wave,
  observer, event listener or mixer means absent. Keep IDs stable across calls.
  Prevent reuse while an old notification, reply or segment state can name one.
  Offsets within P can move after every mutation. Never use an offset as an ID.
* HEADER holds USED, PLAYING, OBSERVER, PAUSED, and f64 OPENED, FED_BYTES and
  ENDED. SERIAL and WAIT identify outstanding work. CURRENT is a byte offset.
  A placement/version check and a rolling check over the used words detect
  accidental corruption. All mutable words, including cursors, belong to Wasm.
  Each entry validates the live rows and grants. Budget for work proportional
  to live metadata per reply and compaction on removal.

## Calls

Arguments are i32 except times in milliseconds, plays, volume and the conversion
below, all f64. Return values are signed i32 except the gain. Zero unused arguments.

* `volume_to_gain(hundredths)` returns 0 through -9600, else an approximation of
  `10 ** (hundredths / 2000)`. It uses range reduction and a scalar exponential
  series. The last bits may differ from Math.pow. The gate uses relative tolerance
  5e-15 at representative levels and exact silence and unity. Given identical
  linear gains the actual item times voice multiplication is compared bit for bit.
* `start(P, id, state, segment, listener, startedAt, delay, plays, volume, prepare,`
  `length, listSpan, count, retain, O)` admits a voice in insertion order. Pass
  the first now() as startedAt. Supply the reference defaults 0, 1, 1, 0 for
  delay, plays, volume and prepare. Negative delay and prepare become zero.
  Plays is the total number of passes. Nonpositive values and NaN become one,
  positive infinity repeats forever. Finite positive fractional plays keep JS
  comparisons. All other times and linear input gains must be finite.
* The list has count consecutive DESCRIPTOR records. TIME and GAIN are f64.
  RATE is positive u32 Hz, CHANNELS is 1 through 65535, WAVE is an optional ID,
  SAMPLES is a split address, BYTES is the logical byte length, GRANT the available
  length. Zero bytes may have null storage. An empty program may have a null list.
  Interleaved 16-bit PCM may end partway through a frame. Item identity is the
  voice ID plus the zero-based list index, including repeated uses of one wave.
* Use retain 0 to transfer the holds already taken by forVoice or direct wave
  resolution. Use 1 for a borrowed program to request one RETAIN per nonzero WAVE
  before the first clock. Never do both. The owner must keep borrowed data alive
  through admission. A rejected start transfers nothing. An accepted start runs
  its first advance in the same operation, even when it ends immediately.
* `run(P, action, select, target, mixer, now, O)` drives TICK, ADVANCE, STOP,
  DISCARD, PAUSE or RESUME. ADVANCE uses BY_ID and the supplied mixer and clock
  for one live voice. STOP accepts any selector. All other actions take ALL and
  target zero. Only ADVANCE takes nonzero mixer or time. TICK obtains a separate
  CLOCK for each voice in insertion order. STOP is idempotent and emits no END.
  DISCARD forgets all voices without closes, releases or increments of ENDED,
  as at process exit.
* `voice(P, select, target, skip)` returns the byte offset of the zero-based
  matching live voice, zero for none. This is the ordered enumeration and
  playing predicate. ALL, BY_ID, BY_STATE, BY_SEGMENT and BY_OBJECT match all,
  voice, state, segment and either state or segment respectively. STOP with ALL
  implements stopAll. A stopping voice leaves queries before the first close.
  A read during a command observes its synchronous callback point.
* PAUSE and RESUME suspend and restore periodic ticks only. The reference has no
  pause method. This models omitting pumps. It never rebases a timestamp, pauses
  a mixer track, or prevents an explicit start, advance or stop. To freeze guest
  time while pumping, keep supplying the same clock. Tracks may still refill.
  A later clock jump goes straight to the observed pass.

A VOICE row stores ID, STATE, SEGMENT, LISTENER, COUNT, TRACKS, NOTIFIED,
ALMOST_ENDED and HELD (the admitted item prefix). STARTED_AT, DELAY, PLAYS,
VOLUME, PREPARE, LENGTH and CYCLE are f64. CYCLE begins at -1. COUNT rows of
ITEM bytes follow. Each begins with its descriptor and has STARTED, TRACK,
MIXER, AT (byte cursor) and POSITION (one-based open order, zero if absent).
ORDER in the first TRACKS items forms the separate vector of zero-based item
indices in open order. A voice disappears on completion and the vacated suffix
is cleared. Retain the numeric event identities externally for queued notifications.

## Command and reply

start, run and reply require a valid O even if the operation will finish without
a command. DONE (0) means complete. WORK (1) writes exactly one COMMAND and
suspends. THREW (2) means a reported host exception has completed its reference
cleanup. Propagate it. DONE and THREW leave O untouched. Only dispatch on WORK.

Supply `reply(P, token, kind, result, x, y, now, O)` for that command, using its
TOKEN and KIND. TOKEN advances once per command, wrapping from 0xffffffff to 1.
Keep a single outstanding effect, including when a reply needs more room. Process
an effect once and save the numeric response until accepted. A refused reply
can be resubmitted with a different output span without repeating the effect.
A stale or mismatched reply fails. Do not retain tokens across wrap or init.

Every command includes WHO (voice ID), OBJECT (state), SOURCE (segment), PASS
(f64 cycle at the call) and CLOCK_MS (absolute f64 time of this advance, zero for
CLOCK, RETAIN and explicit stop). Item commands include WHICH and RESOURCE (wave).
Track commands include DEVICE, HANDLE, HZ, LANES, BITS and WHOLE (each of the
last two u16), LEVEL (f64), PCM (split base), SIZE, OFFSET and AMOUNT in bytes.
All other numeric fields are u32. Unused command bytes are zero.

| KIND | Work in order | OK reply |
| --- | --- | --- |
| RETAIN | Keep RESOURCE once for WHICH | zeros |
| CLOCK | Obtain output then read the current guest clock | x = mixer ID, now = absolute ms |
| BEGIN, LOOP, ALMOST, END | Notify CALLBACK of start, loop, almostEnd, end | zeros |
| OPEN | Open whole PCM16 with supplied format and set LEVEL | x = new track ID |
| ON_VOICE | Invoke observer CALLBACK with null and the item | zeros |
| PENDING | Read capacityFrames and pending() in source frames | x = capacity, y = pending |
| FEED | Offer AMOUNT bytes starting at PCM + OFFSET | x = write result or zero |
| FINISH | Close HANDLE on natural completion | zeros |
| CANCEL | Close HANDLE on loop, explicit stop or start failure | zeros |
| RELEASE | Drop one hold on RESOURCE | zeros |

Use result OK for success. For an effect still busy use RETRY, which answers
BUSY and leaves the same command outstanding. A mixer with no open method is
CLOCK x = 0, consuming due starts silently. Existing tracks still pump on their
original device. A silent track returned by a saturated mixer has a normal ID.
Missing capacity or pending means zero. Integral frame counts are u32. Full or
overfull rings skip the write. Capacity zero offers up to 4096 frames. FEED
advances by the offer even for a short write. FED_BYTES counts the complete
sample length at each successful open, before ON_VOICE and track insertion.
Exhaustion alone never closes a track.

Use THROW for a failed effect. During start this cancels attached tracks and
releases all held items. A failed RETAIN unwinds just the acquired prefix and
does not increment ENDED. During tick a failed open leaves STARTED set and aborts
the tick, keeping the voice. A stop already in cleanup loses the voice on throw
without counting an end, as in JS. The mixer must finish a loop close or retry
it. THROW there is refused. An observer throwing before insertion leaves the
unattached track to the mixer, as in the reference.

Negative results leave all bytes unchanged, including state and O. NEED_STATE,
NEED_ITEMS, NEED_PCM and NEED_OUTPUT require the original player grant, the
complete list, each item's BYTES or COMMAND bytes respectively. FULL requires
more free player room. BAD_RANGE covers illegal grants and aliasing. BAD_STATE
means damaged or incompatible state. INVALID covers invalid options, metadata
or direct advance of a missing voice. DUPLICATE rejects live voice ID reuse.
BAD_REPLY rejects wrong tokens, kinds, values and track IDs. BUSY also refuses
another operation during work. No negative result authorizes a JS fallback.

## Timing and gate

Elapsed time is now minus startedAt minus delay, in that order. Before zero
nothing advances. A jump to or beyond the pass limit emits only END and stops.
A changed pass emits at most one LOOP with the old cycle, even backwards, then
resets starts and closes old tracks. BEGIN occurs once. A nonpositive duration
then ends immediately. ALMOST occurs once on the final finite pass at the
inclusive prepare boundary. Open due items in list order before pumping tracks
in open order. Late starts feed from byte zero. Close in open order and release
in item order, including items never opened.

[player.itest.js](player.itest.js) needs the central entry and generated bytes,
the workspace preload and real Cellar with memory64 support. Each width uses
128 MiB hot. The wide run also reserves a sparse 4 GiB, reaches the boundary
and places state, descriptors, PCM and output above it with a low guard.
The gate drives actual JS callbacks against pending commands, compares whole
records, offered bytes, counters and packed rows, and checks refusal and retry.
Two seeded streams supplement directed cases. Input is synthetic silence and
tiny byte patterns only. No audio device, songs or network are needed.

## НЕ НАПИСАНО

* Central registry, generated bytes, build inspection, tests and activation.
  No production calls, mixer changes, reporting or measurements here.
* Wire the engine owner to the numeric requests, wave store, mixer, observer
  and notification queue. Resolve and pin PCM, deliver signals and translate
  refusals and exceptions at the owning layer. Guest pointer faults and
  cross-thread publication are outside the player.
* COM lookup, decoding, primary replacement, queue delay computation, repeat
  conversion and master/path gain selection remain upstream in objects.js.
  Preserve start metadata needed by segment states after a voice ends.
* No arbitrary JS predicates or reentrant mutations inside callbacks. Use
  numeric selectors or enumerate IDs in the calling Wasm owner. No dynamic
  growth of P, mixer ring implementation or device pause control. Loop close
  requires a nonthrowing or retryable mixer. The gate uses a controlled mixer
  peer to observe the player contract, without running a sound device.
