# user32 messages in Rust

This part is off. Only the gates import `messages.js` here. The reference remains in
`../messages.js`, `../windows.js`, `../system.js`, `../paint.js` and `../../gdi32/`.
The build key is `messages`, with `lib.rs` as source and `messages.bytes.js` as target.
The central build supplies `MESSAGES_32`, `MESSAGES_64` and `SOURCE_SHA256`.

## Ownership and calls

`createMessages(run, width, epoch)` places a process queue. Width is the process pointer
size in bytes, independent of the run's memory type. Supply a fresh nonzero u32 epoch for
every lifetime of a place. Pass the owner's `place` to `openMessages(run, place)` in each
worker. Both entries return `word`, `epoch`, `numbers` and `step`. The two coordinates and the
Rust exports are all an attachment needs. The owner alone has `dispose()`. Stop publication
and join workers before disposal. The owner gives its placement back once. An attachment
does not extend its lifetime. Never call through freed memory.

The owner word is a byte address divided by four. All other addresses are split physical
byte addresses, low dword first, including those for an x86 process on memory64. Supply
i32 bit patterns directly to the raw export. The caller must enforce guest permissions,
pin each contiguous span, and keep the frame and its grants private until return. No stored
pointer into a call survives. Workers use a single compare-exchange and retry `BUSY` after
return. The lock covers the selection and commit together. No host call holds it.

```js
const { numbers: k, word, epoch, step } = entry;
const status = step(word, epoch, k.PEEK, low, high, k.FRAME_BYTES, grantedBytes);
```

All sizes and grants are bytes. Zero the input half of a fresh frame. Offsets in `numbers`
are word indices. Use unsigned words for payloads and signed results for the export status.
`DATA` and `EVENTS` each hold four words, address low/high, capacity and granted prefix.
An absent span has four zeros. The full capacities, frame and owner must be disjoint.
The caller also keeps unrelated active calls' spans disjoint. A capacity that cannot fit
the operation is `BAD_RANGE`. A short grant is `NEED_FRAME`, `NEED_DATA` or `NEED_EVENTS`.
Repeat with the missing prefix granted. The addressed descriptor identifies the loan.
No negative return changes the owner, frame or either span. Other refusals are `BAD_LAYOUT`,
`STALE`, `BUSY`, `NO_ROOM` and `UNSUPPORTED`. Op zero with four zero trailing arguments
retires the placement. Only the owner may use it.

Zero means read the output half starting at `RESULT`. It includes a two-word answer,
`ERROR` (zero leaves last error alone), `REQUEST`, `EVENT_COUNT`, `COUNT`, `DUE`,
`MESSAGE`, `DETAIL`, `BOX` and `INFO`. Unused output words are cleared. A pending request
takes precedence over the return value. Each event is `RECORD_WORDS` words in order.

| Event | Second word | Third word |
| --- | --- | --- |
| `STIR` | thread, zero for all | 0 |
| `ARRIVAL` | same | QS bits |
| `SEND` | window | WM_PAINT or WM_NCPAINT |
| `ERASE_DC` | window | WM_ERASEBKGND |

Deliver events once, outside the call. A fresh post reserves three events, a move replaced
in place two, news two and setting a deadline one. No event buffer is needed for a read
without events. Redraw reserves conservatively. With W windows and T transparent windows,
allow 2(W+1) records for invalidate plus 2W for internal paint, multiply that sum by 1+T,
then add 2W if either immediate flag is set. Each erase needs at most two records.

## Queue

* `JOIN` takes a new nonzero `TID`. Keep its `RESULT` in `TOKEN` for operations by that
  thread. The reserved pair 0,0 is the JS null thread. `END` drops posts for the retiring
  thread, quit, keyboard, look and thread timers. Destroy its windows first. Reuse of the
  number requires another join. There are 128 rows including null.
* `NOW` is a low/high pair of whole guest milliseconds, through 2^53-1. Supply the
  credited clock when arming and the current clock when looking. The high word advances
  across GetTickCount wrap. MSG.time receives the low word. Use unsigned `AFTER` and `DUE`
  pairs for absolute times, both words all ones for infinity.
* `POST` takes `HWND KIND WP.lo WP.hi LP.lo LP.hi TIME X Y SIDE FLAGS TARGET` consecutively
  from `HWND`. Supply already routed input with `INPUT`, including zero coordinates.
  `SIDE` zero means infer from the scan code. Set `EXPLICIT` for a named thread or null
  target. Otherwise window ownership, position and calling thread decide the queue.
  `PROGRAM` rejects a missing local window. The caller supplies broadcast targets separately.
  `UNICODE`, `CARRIED_W` and `CARRIED_L` record provenance. A carried zero high LPARAM
  differs from a lone signed dword. Coalesced WM_MOUSEMOVE keeps the first post's wide
  pairs. Each delivery compares the current low words independently with the original
  ones. On a mismatch WPARAM zero-extends and LPARAM sign-extends. A later matching
  low word restores the original high word, including zero.
  `PURGE` drops the window's posts except keyboard input,
  which loses its HWND. Up to 4096 real posts share insertion order across threads.
* `QUIT` replaces the calling thread's pending exit code from WP. Look order is matching
  program posts, synthetic quit, device input, paint, timer. `PEEK` uses `REMOVE` and
  `PROGRAM` (quit ignores the filter). `GET` implies both. HWND zero selects all, -1
  thread messages, otherwise that exact HWND. FIRST and LAST are inclusive, 0/0 for all.
  The caller supplies DATA for a MSG of 28 or 48 bytes. The x64 alignment hole is cleared
  and the last four bytes untouched. `NO_ACCESS` models a failed writable probe after
  selection, including removal and error 998. Missing GetMessage window gives -1/1400.
  A completed GET of quit returns zero. An empty GET requests `SLEEP`.
* `MESSAGE` holds the raw twelve-word record in POST order. `LAST_MSG` returns presence,
  that record and time and packed position at DETAIL. As in JS, synthetic paint leaves
  the last message alone. `STATS` gives depth, quit count, next due, posted/retrieved/ticks
  at DETAIL and timers/hot keys/delays/windows at INFO. MESSAGE holds lateness away then
  asleep, each a count, two-word sum and two-word maximum.
* `LIVE_KEYS` supplies 256 device bytes (bits 7 and 0), `RESET_LIVE` removes the source.
  `SET_KEYS` sets the thread's synchronous table, `GET_KEYS` copies it or returns zero
  before first use. `GET_KEY` takes KEY and reports whether synchronized in DETAIL.
  The first sync remembers the device state before pending input. Installing a table
  keeps that history. A lookup catches up when the live key changes and no transition
  for it waits in the thread's queue.
  `HOT` uses HWND, WP id, ARG modifiers and KEY virtual key. `UNHOT` uses the pair.
  `COMPOSE` stores a UTF-16 WP for LP and `TAKE_CHAR` consumes through the matching LP
  or returns -1. Sixteen entries are retained. For `CONVERT` on retrieval, `UNICODE` is
  the destination width. `CODE_PAGE` installs 256 little-endian UTF-16 mappings. The
  initial mapping is identity. Reverse conversion uses the first match or '?'.

## Timers and waits

* `SET_TIMER` takes HWND, WP id, LP procedure and ARG period. `ARM` uses the given id
  even for a thread timer. New automatic names start at 0x1000. The return is the id
  or 1 for zero. The minimum period is 10 ms. Replacing a timer preserves its order
  among ties. Removal moves its deadline to NOW plus the period. There is no tick backlog.
  `HAS`, `IS_PROC`, `KILL`, `KILL_ALL` and `TIMER_INFO` use the same fields. TIMER_INFO
  returns the record, period in DETAIL and deadline. `DISPATCH` requests `TIMER_CALL`
  only for a matching nonzero live procedure. There are 1024 timers.
* `NEXT` includes delayed posts. `NEXT_AFTER` skips deadlines through AFTER. Result zero
  means restful for NEXT. `LATER` sets KEY with ARG delay, returning a fresh ticket.
  `CANCEL` uses KEY. On `MAKE_POST`, DETAIL gives key and ticket. Supply both in KEY
  and TICKET to `RELEASE_POST` with the final POST fields or `RELEASE_DROP` without them,
  then repeat the original look. Replacement or an earlier due item can make a ticket
  stale. The original look does not consume any item while requesting its payload.
* `WAITING` and `NEWS` return current and new classes. `STATUS` takes ARG mask, returning
  GetQueueStatus and both unmasked values in DETAIL. `INPUT_STATE` tests key or button.
  `SENT` publishes ARG inbox presence, zero to clear. `DIRTIED` announces paint.
  A program look requests `RECEIVE` for a pending inbox. Deliver it before retry.
* `WAIT_MESSAGE` looks without removing. `WAIT` takes ARG wake mask, EXTRA object count,
  AFTER deadline and optional `AVAILABLE` and `WAIT_ALL`. `POLL` requests a zero-time
  kernel poll. Return its answer in KEY with `POLLED`. Ready objects win a wait for any.
  Wait for all polls only with matching input. Timeout is 258. `SLEEP` supplies the next
  useful absolute deadline in DUE. Take the host bell count before looking. After waking
  use `SLEPT` for latency accounting and look again. No browser sleep occurs in Rust.

## Windows and updates

`WINDOW` creates or revises HWND for its original thread. TARGET is parent or zero.
The eight words starting at WP are signed client and outer RECTs in screen coordinates.
Supply style in ARG, extended style in EXTRA, and visibility exceptions `HIDDEN`, `DYING`
and `FROZEN` in FLAGS. Parent chains must terminate. Rows follow registration order,
parents before descendants for painting, opaque children before transparent ones.
`DESTROY` removes a leaf, including its posts, hot keys and timers. A parent with live
children returns BUSY. `LOCK_UPDATE` takes one HWND, zero releases it as in paint.js.

`REDRAW` takes the RDW flags in FLAGS. No DATA means whole client. One RECT is ordered
before use. With `REGION`, ARG counts up to 64 supplied rectangles. Use invalidate 1,
erase 4, validate 8 and update-now with all children 0x180 for UpdateWindow. Incoming
areas are clipped through ancestors. Subtraction keeps top, left, right, bottom order.
More than 64 resulting pieces collapse to their bounding rectangle. Frame, erase and
internal paint are separate debts. Removing WM_PAINT only consumes internal paint.

`UPDATE_RECT` writes an optional RECT and returns whether paint is owed. `UPDATE_RGN`
returns complexity and writes normalized GDI bands. Both take ARG for immediate erase.
`RAW_RGN` gives the stored pieces. COUNT is the rectangle count, BOX the bounding RECT,
DETAIL the pre-call debts and current painting DC. `BEGIN` takes WP DC and DATA for
PAINTSTRUCT (64/72 bytes) followed by the raw clip rectangles. It clears the debts
before dispatch. Execute frame then erase requests. `FINISH` takes the same DC and
structure, ARG the erase reply, to settle fErase. `END_PAINT` releases the matching
painting marker. A new invalidation between BEGIN and FINISH survives.

## Gates

Use the central serial reservation, regenerated bytes, the cork workspace preload, Node
workers and shared memory64. Each run uses 64 MiB hot storage and six thread slots.
Wide runs reserve 4 GiB, cross its boundary in a deliberately unaligned buffer and
place frames and events above it. Both guest widths run on both backing widths.
`messages.itest.js` compares seeded queue transitions, deadlines, key bytes, JS notices,
status, counters and MSG bytes. It checks both parameter words across repeated peeks
and removal of merged moves. The keyboard program starts with fresh JS and Rust queues
and compares installed and live Ctrl state through release and re-press.
`paint.itest.js` compares paint.js records and sends,
then uses createWindowFunctions with a real parent and child. `workers.itest.js` starts
two participants in one test on each memory width. Both post to capacity, claim the
same combination and allocate timer ids. Refused calls compare the complete placement
and I/O arena twice. Another seeded program compares each retried turn with an
uninterrupted second owner, including a placement above 4 GiB on memory64. Only the
stored owner word differs. Reopening that placement must reject the old epoch.
No local execution or mutation run was performed.

Two negative controls after regenerating the part for each change

* In `due_timer`, change `due >= earliest` to `due > earliest`. The first equal-deadline
  peek must give id 8 even after retuning and reusing a released slot.
* In `retrieve`, clear the paint window's N on removal. The directed peek after cutting
  a hole must retain all four pieces until BeginPaint.

## НЕ НАПИСАНО

* Registry, generated bytes, activation, reporting and integration with guest traps, user
  words, the scheduler, doorbells, window directory, kernel handles and graphical adapters.
  This part does not pump the browser or call guest code. Requests are numeric. There is
  no fallback. The host must order notifications from concurrent turns.
* Input hit testing, capture, focus retargeting, mouse activation, double-click synthesis,
  hooks, raw input, hover payload creation, full TranslateMessage, multibyte code pages,
  broadcast and cross-process routing. A program post with an unknown window is local-only.
* Sent-call payloads and reply stacks, APC handling, kernel wait registration, alertable
  and nonpollable waits, and recovery after worker death. There is no blocking wait inside
  the module. Thread exit requires explicit END after destroying owned windows.
* Window classes, z-order changes, geometry decisions, scroll exposure, GDI region handles,
  DC acquisition and clipping to screen visibility, drawing, caret and presentation.
  The owner expects final geometry and resolved region bytes. Immediate sends are a batch.
  Child coverage is settled at issue time. Guest reentry between sends, recomputation
  after callbacks, recursively spreading old damage through transparent siblings, and
  nested paints reusing one DC are incomplete. An erase event needs the host's DC.
* Automatic capacity growth, thread id zero distinct from null, fractional clock diagnostics,
  recovering epochs after counter exhaustion, per-message histograms and host look counters.
  Hot keys and delayed posts have 256 slots each. The module checks structural bounds,
  not the integrity of arbitrary external edits to its private rows. The caller owns pin
  provenance, epoch uniqueness and synchronization of attachment lifetimes.
