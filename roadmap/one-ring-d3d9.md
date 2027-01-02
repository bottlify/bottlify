# One ring for Direct3D 9: the guest's records played once, by the side that draws

Status: plan, no code, agreed to 2026-12-31; begun once the Rust core stands on its own. It goes on
from [`one-transport.md`](one-transport.md), whose
measured numbers are repeated here with their source; a number that is not from there is marked.

## What it is for

A Direct3D 9 call that needs no answer is a record in a ring of the guest's memory. The engine's
thread plays the ring on a device of its own that draws nothing, and sends the same bytes to the
graphics worker, which plays them on the device that draws. The first playing is JavaScript in the
hottest place there is.

In the bench of `one-transport.md` (2,400 draws a frame, node 24.24.0) the engine's thread took 4.0
ms a frame, and 1.7 with nothing played on its device. States, matrices and constants are left out
since (`d3d8/owed-states.js`). Draws, streams, indices and textures are not, and are what is here.

Dead Space on a Mac, a second of play, of the program's own profile: CreateVertexBuffer 212 ms,
Release 229 ms, SetSamplerState 269 ms. Each plays the ring before it is made, so most of that is
thought to be the draws waiting there. **Not proved**: `ringPlay` in the game says it, and this plan
waits for its numbers in Dead Space, The Sims 2 and Call of Duty 4.

## What the engine must see of a record

| What | Why today | What takes its place |
| --- | --- | --- |
| the bytes of a dynamic buffer a draw reads | it lends the worker those, copied where the program may write again | the storage itself, below |
| the object a pointer names | the record has a COM pointer, the worker's objects have numbers | a table of the worker's by pointer, told as an object is published and let go of |
| that a target was drawn into | a later lock or copy of it waits for the GPU | the ring's place at its last draw, kept by the routine in the surface's block; no draw is played to know it |
| what a state block captures | the values as they were in the middle of the ring | as now: `owed-states.js` lays them by from the records, with no device |
| the count of references a binding holds | `Release` of what the ring may still bind | the ring names the pointer: the look there is today (`syncFor`) |
| a draw refused | D3DERR_INVALIDCALL is answered at once | proved in the guest already (`SHADOW.DRAWABLE`), else the call crosses |

**The dynamic buffer is the one that decides it.** A lend is made because the program writes again
into bytes the worker has not read. Direct3D says when it may: NOOVERWRITE promises not to touch what
was drawn from, and DISCARD gives other memory. The guest's Lock moves a buffer to another storage by
itself where the device made one ahead (`leftBehind`). So:

- the Unlock routine writes the range into the ring, as a record;
- the worker reads it in place when it comes to it, and its place in the ring is a word the guest sees;
- a storage left by DISCARD is taken again once that word has passed the last draw of it;
- a Lock with neither flag over bytes not read yet is the host's, and waits, as it does today.

No lend, no hold of pages and no copy, for the buffers that go this way. A program that writes with no
lock, or under NOOVERWRITE over what it drew, is not caught by it: such a buffer is found by the
pages it writes, as now, and goes back to being lent.

## Who answers a draw

The guest does already. A routine takes a draw into the ring only where it has proved the device
would answer D3D_OK (`commandChecks` in `seam/routines/command.js`), and the program has that answer
before the engine sees the record. What it cannot prove crosses, and the engine answers. Nothing of
this changes: a draw the ring has can no longer be refused, by whoever plays it.

| the device's check (`drawPreconditions`) | 8 | 9 | what the routine has of it |
| --- | --- | --- | --- |
| between BeginScene and EndScene | yes | no | `DRAW.SCENE` |
| a count of primitives that makes a vertex, a type there is | yes | yes | the arguments (`within`) |
| a declaration, or an FVF with a position | yes | yes | `DRAW.DECLARED` |
| stream zero holds a buffer, where the declaration reads it | D3D_OK, nothing drawn | D3D_OK, nothing drawn, or folded into the base | `DRAW.STREAM`, else it crosses |
| an index buffer | D3D_OK, nothing drawn | D3D_OK, nothing drawn | `DRAW.INDEXED`, else it crosses |
| a stream's offset that no base folds | - | refused | in `DRAW.STREAM` |
| a shader for software processing on a mixed device with hardware on | - | the first draw refused | `guardDraws`: while such a shader lives every draw crosses |
| a user pointer's bytes, stride and count | yes | yes | the arguments; the bytes are in the record |

**The block has to stay true.** After each of its own entries the host writes the block from the
engine's device (`ringState`): what is declared, the streams, the indices, the targets, what is
bound. A device that no longer plays the bindings would write old ones over the routines' new ones,
and the next draw would be proved from them. So bindings go on being played there until the block is
their only home and `ringState` writes what the crossing call itself changed.

## With the core in Rust

The reader must be the Rust one, or the work is done twice. The contract is the ring, not a class:

- **records**: the command table's, whose stamp the module has to match; new ones join that table;
- **words**: the worker's place, a storage's last draw and a surface's last draw, in `seam/block.js`,
  with the offsets in Rust made from them by the build;
- **the JavaScript renderer reads the same ring** by the same table: it is what the Rust is held to.

A record is copied once, into the module's own memory: it does not see the program's. Direct3D 8
goes by the same steps with 9, as its records are read by the same code (`legacy.rs`).

Three records are asked of the seam's side, their words to be settled there:

| record | words | written by |
| --- | --- | --- |
| an object published | its pointer, its kind, the number the worker made it by; for a texture's surface the parent, the level and the face too, as it can outlive the program's use of its texture | the host, as the object is made |
| an object let go of | its pointer | the host, once it is neither held nor bound, not at the program's Release; before the pointer can be another's |
| a range unlocked | the buffer's pointer, the address of the storage that lock was given (a DISCARD moves it in the guest), the first byte, the count, the lock's flags | the Unlock routine |

What is unlocked of a texture or a surface stays with the host.

**Who reads the engine's device after the ring**, besides the getters, the state blocks and
`ringState`. Each needs another source before the playing of what it reads can go:

| reader | what for |
| --- | --- |
| `shipPending` in `remote/replay.js`, by `boundTextures` | which unlocked textures are lent before a run. Left with old bindings it breaks silently: the worker reads bytes nobody guarded |
| `drawsFrom`, by `drawnStreams` | which bytes of dynamic buffers a draw reads |
| `pictures.drew`, at draws, copies and fills | that a lock of a target has to read it back |
| a lock given before its picture is there (`remote/given-locks.js`, to come), by that same count (`surface.pixelsAsked`) | whether the lock would have waited. Too low, and the program is given old pixels as the new |
| the same lock, in `make()` of the recording | any call of Direct3D under it asks the GPU sooner: a record the worker reads past `make()` has to ask as well |
| `noteUndrawable`, `streamBias` | what a draw left out is said of |
| the references what is bound holds | Release, and a Reset refused while something of the default pool is held |

**Direct3D 8 has the same and none of its own** (gone through 2027-01-01, by reading). Its `ringState`
writes what 9's does but for what 8 has not: samplers of the vertex stage, a declaration and shaders as
objects, a stream's offset, the scissor; it adds `BaseVertexIndex`, and its shaders are handles. The
guest's routines keep those words of the block already (`seam/routines/bound.js`, for both). Its
getters of what is bound (`GetTexture`, `GetStreamSource`, `GetIndices`, `GetVertexShader`,
`GetPixelShader`) are guest code with the host's behind them, and `shipPending` and `drawsFrom` are one
code for both. So 8 takes each step with 9.

## Steps

Each stands alone, is measured by the pair in Call of Duty 4 and Warcraft 3, and can be the last.
None may lengthen the engine's list of files (`tools/checks/thread-loads-baseline.json`).

**An address is 64 bits wide from the first step**, decided 2027-01-01: the core reads the ring and the
program's memory itself, so a 64-bit program goes the same way as a 32-bit one and not by a work of
its own later. What the core takes as an address, in a record it adds and at every read of memory, is
a `u64` or a place in a window of it; each gate runs at both widths from its first commit. A
64-bit program is drawn by the core since 2027-01-01, which then read nothing by an address. If
the width costs the 32-bit road anything, the number is shown before the step lands.

0. **What the playing costs** (measured 2026-12-31 on 13b5700, Call of Duty 4 in a fight, 20 s, an
   NVIDIA L4, one run each, JavaScript and Rust): 277 and 299 ms of each second of an engine's thread
   that has none to spare. Calls 128 and 139 of it, writing for the worker 54 and 59, finding objects
   24 and 25; `DrawIndexedPrimitive` alone 115 and 125, at 2 us. Draws over buffers nobody writes are
   35 %, with indices written 35 %, with both written 25 %, with vertices written 5 %. **The questions
   in the middle of a frame are still to be counted**, by name.
1. **The guest's block is the one home of the bindings.** `ringState` writes them no more, and a gate
   holds the block to the engine's device at every draw, `boundTextures` first. Nothing is faster
   for it; without it nothing after is safe. **The gate comes first, alone, and changes nothing**: the
   two agree only as a run has been played to the block's own end. Before it the block is ahead, as the
   routines have recorded more; after it the crossing call moves the device, and `ringState` writes the
   difference and would hide a routine that forgot its word. So it compares there, at the end of a whole
   run, over the seeded programs of both versions and both widths. **The gate stands** (2027-01-01,
   `seam/bindings-contract.itest.js`, two threads stopped within each other's calls). It found two
   wrong words, both mended: Direct3D 8's shaders at 64 bits were read at the place of a 32-bit
   argument, and Direct3D 9's stream zero stayed fit to draw from after a declaration that reads
   nothing of it. One is left, slower and no less right: that such a declaration needs no stream zero
   only the host knows, so it is a word the crossing call will have to write. State blocks are not in
   it: an Apply sends the draws after it to the host. What the gate finds is mended in the
   routines, and then the host's entries that bind write their own words and no others.
2. **Draws over buffers nobody has written since the last draw from them** are not made on the
   engine's device. They need no lend; the target's mark is the ring's place at its last draw, kept
   by the routine in the surface's block. Not written is both: no lock since (a mark in the buffer's
   block) and no page of it written, as a program may write through a pointer it kept. How many of
   the 65 % this takes in was counted on 8e349f9 (the same game in a fight, 20 s, one run, by the
   JavaScript | Rust player): neither locked nor written since the last draw from them are 69.1 |
   64.4 % of the draws - with no buffer that can be written 33.8 | 33.9, indices 22.9 | 19.7, both
   8.5 | 7.4, vertices 3.9 | 3.4. **Two thirds, not one.** Of the draws with both written a third
   is untouched: a lock counts for the whole buffer, so by its range there may be more.
   **Done first, 2027-01-01 in another form than the block's marks**: a walk in Rust answers the next
   record the device must play (`remote/walk-rust/lib.rs`), with what is known of the buffers beside
   the run; the other kinds of records go into the same function one by one. On the bench of 2,400
   draws (`d3d9-ring-draws.mjs --rust`, `--whole` for the ring played whole; node 24.24.0, a 4-core
   Linux VM, medians of 90 frames, three runs of each by turns) the engine's frame is
   3.44 -> 2.01 ms (mixed: 3.46 3.44 3.21, 2.24 2.01 1.96), 3.11 -> 2.10 (shader: 3.05 3.11 3.16, 2.01 2.10
   2.10), 3.01 -> 1.84 (still: 3.01 2.95 3.05, 1.84 1.90 1.82) and no different where each draw is of
   bytes just written (appended, eight pairs
   with the order swapped, 240 frames: medians 4.78 and 4.68, the pairs' differences -0.30 to 0.20). In a
   game it changed nothing at first (69335180c, Call of Duty 4 and Crysis): a program that writes some of
   its buffers and not others had 7 draws of 77,000 passed over, as the walk ceased to know the others
   where it ceased to ask about the first. Since then 42 of a hundred are in such a program
   (`ring-walk.itest.js`); the games are not measured again yet.
3. **Rust finds objects by pointer**, by the two records above. The list of objects beside a run
   goes, and the work of making it.
4. **The range as a record, storages by the worker's place.** The most of the draws, so the main
   step. What waits for the worker is bounded as the stash is, 16 MB or a share of the bottle if that
   is less: an Unlock or a DISCARD past it waits until there is room for its own bytes, not until all
   is read. A write outside a lock, and one under NOOVERWRITE over what a waiting draw reads, are
   found by the pages written, as now, and that buffer goes back to being lent.
5. **The worker reads the guest's ring itself.** A call that crosses says after which place of the
   ring it comes. The second writing goes. [Below](#the-last-step-the-worker-reads-the-ring).

**Beside these, the device's lock** (read in the code, not tried). A routine that finds the lock held by
the engine leaves for the host and waits for the whole play: 19,533 times in 400 s of Crysis, about 1 ms
each, against 432 for a full ring. If the walk leaves much of it, the ring is played in pieces of 0.1 to
0.2 ms with the lock let go of between, at the end of a record in `take` (`seam/shadow.js`).
`DRAWS_PENDING` then stays raised to the last piece, or the guest writes under a draw not played; each
piece settles what was unlocked and is held first; and the end is the one seen as the play began.
Since 2027-01-02 a routine waits for the engine's hold on the spot for some 0.2 ms before it leaves
(`HELD_TRIES`). A program that draws on one thread and sends textures on another, 300 frames of 200 draws,
node 24, three executors, a fake GPU: left for the engine's hold 963 to 1,233 times a run before, 128 to 178
after, and the executors waited for 0.45 to 0.61 s before, 0.24 to 0.28 after (six runs and three). The engine held the lock
for 8 us in the median, 0.06 ms in nine of ten, 0.2 to 0.3 in 99 of a hundred and 9 ms at the most: what is left is
those last, and the play in pieces is for them.

## The last step: the worker reads the ring

Status: plan, no code, 2027-01-01. By reading alone: no number here was measured but where it says so.

Why: in a fight of Call of Duty 4 graphics is 16.2 % of the engine's thread (69335180c, 25 s, one run),
spread over a dozen functions of 70 to 250 ms. Most of them are the second playing and what it is fed.

**What the worker reads by itself**

| what | where it lies | what has to be made |
| --- | --- | --- |
| the records, up to the last one whole | the ring, as the routines write it | its own place, `READ`, a word of the block that the guest sees |
| the object of a pointer | a table by pointer in the run's memory, written where an object is published and let go of | the table, in Rust: the next piece, read by the walk first |
| the bytes of a buffer | its storage, in place | a record of each Unlock: the storage, the range, the flags |
| which calls of the host come between | the ring of calls there is | each says the place of the guest's ring it comes after |

A texture's levels, targets read back, state blocks and every call with an answer stay with the host.

**How bytes written again are known of before they are read**

| the program | today | then |
| --- | --- | --- |
| DISCARD | moves to a storage the host let go of | the same, let go of once `READ` is past its last draw; none free, the lock is the host's and waits |
| NOOVERWRITE | the host lends at the draw | nothing to do: it promised. A breach is looked for, below |
| a lock with neither, over what is not read | the host claims: a copy of what was lent | the same copy, made of the range not read, and the record pointed at it; the program does not wait for the worker |
| a write with no lock, or a promise broken | found by the page's mark at the next draw | by marks and ranges together, below |

**The weak place.** A store of the program's leaves a flag on its page and no time (`WATCH` and `WRITTEN`,
`modules/cork/src/runtime/pages.js`): written since somebody last looked. A look arms the page again for
every watcher, and two threads are told apart only by the engine's clock (`write-clock.js`). So "written
after this record" would be a look at the pages at each Unlock, by the engine's thread, and cannot be a
word the routine writes. And a page is 4 KiB: a program that appends writes beside what a draw not read
yet needs, and breaks no promise. So the pages only say where to compare: a breach is bytes a draw reads
that are others, where no Unlock after the record and no lock held now covers them. That is looked for by
the engine once a run, not at each record.

To be measured before any code: what such a look costs (`tools/bench/write-looks.mjs`), and how many
buffers of Call of Duty 4, Crysis and Warcraft 3 break the rule (`bufferRules`, `tools/live/README.md`).

**What the gate holds.** A way of its own in `replay-contract.itest.js`: the seeded programs of both
versions and widths through the device that draws itself, through today's ring and through the worker that
reads, everything the GPU is asked compared. The worker is stopped at any record, and the program goes on
writing past it - by each row above, and by breaking each. Sabotages: a storage let go of a record too
soon, an object's pointer given to another while a record names the first, a host call played before its
place, a look left out, a range one byte short.

**Where it stops**

- A breach found: the draw is a loss, said and counted, and that buffer is lent for the rest of the run.
- A pointer that is in no table, or a record that is not whole: the worker reads no further, and the
  engine plays the root from `READ` on as today. So the playing there stays until the games have run with
  none of it, and goes with the JavaScript renderer, not before.
- The ring full: the program waits for `READ`, not for a playing. That wait is counted beside the lock's.
- The step is given up if the buffers that go back to being lent carry most of the draws in either game.

**The table by pointer** (built 2027-01-01, `seam/ring-names.js`, `names` in `remote/walk-rust/lib.rs`). A
table of 8,192 pointers in the run's memory: the place a pointer is at is its object's number. One pass in
Rust finds the numbers of a run's objects, and stops at a pointer it has not, which the host looks up once.
The entry goes as the publisher forgets the pointer. In the bench of the walk (2,400 draws a frame, node
24.24.0, five pairs a stream, medians) the engine's frame went from 2.28 ms to 1.78 (mixed), 2.27 to 1.76
(shader), 2.02 to 1.50 (still) and 5.21 to 4.78 (appended). The same table in JavaScript was within a tenth
of it: the form is what paid. No game is measured yet; the report says how many were found so (`ringNames`).

Not done: the worker is still sent its own numbers, one list a run (`list` in `remote/wire.js`), and the
records' lengths are still read in JavaScript as the ring is taken (`lengthAt` in `seam/shadow.js`).

**In what order.** The records' lengths checked by the same pass: no JavaScript goes over each record
then. `READ` and the records of Unlock, while the engine still sends all, so that both are compared in a
game. The worker reading, and the engine sending only what crosses. Each can be the last.

## How the graphics thread waits

Each sleep of it today is a promise (`lookAsync`, `sleptAsync` of Cellar's bell), as it has to come
back to the browser's loop for what the GPU tells. That is half of the way to no garbage, and a turn of
the loop for every run of records. In wasm a thread sleeps by `memory.atomic.wait32` and makes nothing.

What does need the loop, by what the code asks for (not counted in a game yet):

- **a picture shown from a canvas of the worker's**: the browser takes it as the task ends, so one turn a
  frame shown, at the least;
- the GPU done with a frame (`onSubmittedWorkDone`), which the frames on their way are counted by;
- bytes read back (`mapAsync`): a lock of the back buffer waits for that turn;
- a pipeline made aside, an error, the device lost.

So: **within a frame the thread sleeps in wasm**, on the ring's word; it goes back to the loop after
`show`, and while something is asked of the GPU that only the loop tells. Where a read is under way it
may not sleep in wasm at all, or the program waits for ever: that is the case to have a test first. How
often a frame needs the loop in Call of Duty 4 and Warcraft 3 is to be counted before it is built, and
the bell is Cellar's, so the form is its keeper's to settle.

## Gates

- `replay-contract.itest.js` and `frames-contract-9-*`: each step a way of its own beside those there,
  the seeded programs down it and through the device that draws on the program's thread, everything
  the GPU was asked compared.
- A draw refused by each check above, on both versions: the same answer at the same call, and the
  next draw proved from the state it left.
- Step 4, a write outside every lock and one under NOOVERWRITE over bytes a waiting draw reads, and
  the bound reached: the Unlock goes on as soon as its bytes fit.
- Step 4, a program of its own: DISCARD, NOOVERWRITE and plain locks in every order with draws, a
  worker held back at any record, a storage taken again too early made to show.
- An object let go of and its pointer given to another while records name both.
- The Rust and the JavaScript over one recorded ring, word for word.
- A game each of a run of draws over static buffers and over dynamic ones: the frame rate, the engine's
  thread and the memory, none worse.

## Beside it

- **One picture of the screen too many.** The core keeps a second image of the back buffer
  (`front-adapter.mjs`), for a frame lent to the screen while the next is drawn: 9 MB at 1920x1200.
  Whether the screen can be given the picture without it is not looked into.
- **A lock of a back buffer that answers before its bytes are there**, and waits at the first touch
  of its pages: whether programs touch them at all is being counted. The core's part would be that
  answer alone.

## What may stop it

- The worker is the busier thread in some games: what is taken from the engine is not added there, as
  it plays the records already, but reading in place holds storages longer.
- A program that asks in the middle of a frame waits for the worker each time. Nothing here makes a
  new question; one the engine's device answers from a draw it made is to be looked for in step 3.
