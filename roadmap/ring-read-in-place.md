# The worker reads Direct3D's ring: the reading side

Status: agreed 2027-01-02 with Direct3D's side, not merged into a game yet. The engine's own reader goes by
Cellar's `openTape`, so `READ` and `ROUND_BASE` are in every block; nothing asks for a place yet. By reading
alone; what is not measured is said so. It fills in one step of [`one-ring-d3d9.md`](one-ring-d3d9.md),
"The last step: the worker reads the ring": how the worker reads, and when what a record names may be given
back or written over. Direct3D 9 first, 8 and 7 by the same code, both widths from the first commit.

## What stays as it is

The routines write as they do (`seam/routines/command.js`). A record's length is its last store, an
`xchg`, over zeros: so a thread that reads a length finds the record whole. What is read is made zeros
again. The head goes back to the start by one compare-and-swap, from where it was read. The ring is
pinned for the device's life. All of that holds for a reader on another thread; today it is the engine's.

## The words, in the device's block

| word | who writes | what it says |
| --- | --- | --- |
| `COMMAND_HEAD` | routines, and the reader as it starts over | as now |
| `READ` | the reader | the place it is done up to |
| `ROUND_BASE` | the reader | the place the head counts from; its lowest bit is set while it starts over |
| `READ_SLEEPS` | who waits | how many sleep on `READ` |
| `CLEARED` | the reader | the bytes made zeros |

**A place** is one word: the bytes of records written before it since the device was made, on from 0 past
2^32. A routine's own is `ROUND_BASE` + the byte its record ends at, taken before the record's length is stored,
and asked again while `ROUND_BASE` has its bit. It is passed where `place - READ` is 0 or more than the ring's
bytes: one load and a compare, in a routine or in Rust. The crate has `after`, `now`, `passed` and `wait`.

**The count goes past its word**, and may: at a megabyte a frame, 60 a second, about once in 70 minutes.
What is not read yet is never further ahead than the ring is long, so a place reads as passed unless it is
that near. An old place that the count has come round to reads as not passed while the reader goes over one
ring's length, and then as passed again: a storage is left alone for a frame or so, or a wait is that long.
None is ever taken for read that is not.

## What waits for a place

One list a device, in order, the engine's: a place and what is to be done once the worker passed it.
It is looked at where something is wanted of it: room in the heap, a storage for a DISCARD, a lock.

| what | its place | until then |
| --- | --- | --- |
| an object let go of: its block, its memory, its pointer's entry in the table | `now` as the last holder lets go | the pointer is no other object's |
| a storage a DISCARD left | the end of the move's record ([below](#a-new-place-for-a-discarded-buffer-one-form-for-three)) | the lock takes another; with none free it waits for the oldest |
| a plain lock, UpdateTexture, UpdateSurface, or a write with no lock, over what may be unread | `now` if the buffer is bound, else the later of when it was last unbound and of the last record that names it itself: a word of its block, written by the routine that binds another or writes such a record | copied aside, or waited for, as today with a lend |
| NOOVERWRITE | none | it promised |

**Records that read what is not bound**, by the tables of commands: Direct3D 7's DrawPrimitiveVB and
DrawIndexedPrimitiveVB, StretchRect, CopyRects and Buffer.Rename. A state block is none: it holds its
objects, and is let go of at a place of its own.

The bytes that wait are bounded as the stash is, 16 MiB or less. Past it the program waits for the oldest.

**Counted by the stand**: no draw's bytes were written over before they were read in 119,725 reads of Call of
Duty 4 and 103,828 of a second game; in Crysis one buffer, by an honest NOOVERWRITE. Who breaks the promise is
found as `one-ring-d3d9.md` says, is said aloud, and that buffer is lent for the rest of the run.

## A new place for a discarded buffer: one form for three

Direct3D 9's Lock with DISCARD, Direct3D 10's Map with WRITE_DISCARD and the walk in Rust all need the same:
bytes nobody reads any more. Direct3D 9's block has it nearly so already: two other storages (`SPARES`), and
a flag beside each that the host sets once it has played the move (`SPARE_FREE`). **The flag becomes a
place.** Then nobody has to set it.

| a buffer's words | |
| --- | --- |
| `BASE` | where its bytes are now |
| `SPARES[n]` | its other storages, 0 for none |
| `SPARE_LEFT[n]` | the place at which the buffer left it; a new one's is `READ` |

DISCARD, by whoever plays it, under the device's lock:

1. The first spare whose place is passed. None: see below.
2. A record of the move is taken. Its own end is the place: every draw before it read the storage left.
3. The two addresses change places, and `SPARE_LEFT` is that place. The record's length is stored last.

None passed, and the host is asked: it adds a storage where the buffer has a word for one and the bytes of
all storages that wait are under the bound; else it waits for the oldest place, and the lock goes on by step
1. It does not copy and does not take a storage a draw may read.

- **NOOVERWRITE** moves nothing and asks nothing.
- **A lock with neither flag** asks for the place of the last record that may read the storage it is in:
  `now`, where the buffer is bound. Passed, it goes on in place. Not passed, it is the host's: a wait or a
  copy, as today.
- **What the program wrote before and did not write again** is undefined after DISCARD by the contract; the
  copy of it that Direct3D 9's move makes today (`moveCopyCode`) stays as it is.
- **The buffer let go of**: each storage is given back at its own place, the current one at `now`.
- **A GPU's copy is not this.** A place says the bytes were read, not that the GPU has drawn with them.

Direct3D 10 has the rule by counts since 2027-01-02, as its storages go round in one order: the next is free
where the moves the host has played (`BUFFER10.PLAYED`) are fewer than `COUNT` - 1 behind those made. When
the worker reads the ring, `PLAYED` is its to count.

Three owners, one rule: the words and the order above are this page's, the routine that plays them each
one's own. Two spares are what Direct3D 9 has; how often a third would save a wait is not measured.

## Calls that cross

The worker gets the calls in their order already, in the engine's ring. So nothing has to be said in the
guest's ring: where a run was sent as a copy, the engine says *play the ring up to here*. It waits for no
call and guesses at none. (A record `HOST` in the guest's ring was agreed on first, and is not needed.)

- **A run read through is said so after it**, in the same order, and the worker moves `READ`
  (`readThrough`). A run nobody recorded, made inside another call, is read through by the engine in its
  turn.
- **The worker a whole round behind**: the program never waits for it. It writes the next round as far as
  the worker is in the one before; its limit, `COMMAND_BYTES`, says so. Where a record has no room under it,
  the routine leaves for the host, as with any full ring, and the host makes that call itself. Each such
  call looks again, and the ring goes on as soon as the worker did. (`ring-reads.test.js`: a worker that
  stands.)
- **The ring's memory** is given back once the worker is past all it was told of, 10 s at most, or has
  ended; else it is not given back, and that is said.

**Built 2027-01-02, to compare alone** (`graphics: { ringReads: 'compare' }`, Direct3D 7 to 9): the copies
go as ever, and the worker compares each run with the ring where it lies. In the tests' program with 200
draws a frame, 3,552 runs of 23 MB over 22 rounds, none was another. A game is not measured yet.

**And without the copy**, as a run has it from 2027-01-02 on: the record of a run is where it lies, and the
worker plays it there. `'copy'` is the other way; `'compare'` went with its record once it had nothing to find (`transport-in-rust.md`). The seeded programs of
`replay-contract.itest.js` go this way too (`ring, in place`). In 125 s of Call of Duty 4 the worker was sent
41 MB, not 545, at the same 25 frames a second; 504 MB compared before that, and 706 MB of Warcraft 3, had no
run that was another. The worker was a round behind at 4.4 % of the takes, so the ring is 2 MB now and the
ring of calls 1 MB, where they were 1 and 2. Only where the graphics thread is a thread of its own.

## What draws read of dynamic buffers

Measured 2027-01-02 with everything still lent and each draw's bytes compared where they lie
(`remote/draw-reads.js`, one run a game, the comparing itself slowing Call of Duty 4 to a third, so that the
worker was behind 125 times as often):

| | reads | bytes read | bytes lent | reads that found others |
| --- | --- | --- | --- | --- |
| Call of Duty 4 | 1,138,591 | 16.8 GB | 1.33 GB | 36,519 (3.2 %) |
| Warcraft 3 | 3,992,198 | 3.41 GB | 3.01 GB | 0 |

So two things are needed before nothing is lent: **the program kept off what is not read yet**, and **no
byte read twice** that was not written since. A lock's range says neither: Call of Duty 4 locks eight times
what it draws.

**Who says what was written**: the engine's write watch, as today. A program writes outside its locks too,
and the tests hold us to drawing that. What changes is what becomes of the answer: the spans written since
they were last sent go as `READ_IN_PLACE`, which a record has already, and not as lends: no page held, no
slot, no claim, no copy. Today such a range has the program wait for the worker (`fence`). With the places
below it need not.

**What keeps the program off**, by a run's place (`hand.told` as the run ends) for each storage its draws
read:

1. A storage a DISCARD left is free once the worker passed that run, not once the engine played the move:
   `leftBehind` (`seam/shadow.js`) waits in a list looked at after each take. The routine and its flag stay.
2. A lock with neither flag, or a DISCARD with no spare: the block's `LENT` word is up while the storage is
   read, so the routine leaves for the host; the host's lock waits for the place. More spares before a wait.
3. A write of the host's (`claim`, `claimAtEnd` in `remote/replay.js`) waits alike, and a storage given back
   (`freed`) is given once passed. `leftStorage` claims nothing then: 1 covers it.
4. A store outside every lock over bytes not read yet, and one under NOOVERWRITE, are the program's breach.
   The page is found written by the next look, so the draws after it are right; the one before it may not
   be. A test says which, and a count is kept.

**Draws outside a run** keep their lends. **After that**, in Rust: the look once a run for each storage, not
at each draw, and the worker's own list of what it has taken.

## Reading, sleeping, and what is out on the disk

- The worker reads the ring where it is pinned, and a buffer's bytes by `Space::hold` of the crate, a frame at
  a time, let go of as the draw has copied them. A frame out on the disk is not held: JavaScript brings it
  back. For that the worker opens the program's space by its place (`remote/guest-space.js`, built 2027-01-02,
  nothing calls it yet), and reaches the run's page file by the channel its root has to the cache. A frame that
  is a file's, not read yet, is the program's thread's to bring. The run's thread answers the worker in any
  wait of its own, so neither waits for the other; and a process lets go of its roots before its memory,
  one that was killed too, so nothing is held in a space that ended.
- No store in a routine rings a bell. The engine looks at the head between slices, as it does now
  (`drainRings`), and rings the worker's. A worker that found records looks again before it sleeps.
- A program waits only for `READ`: the ring full, no storage free, the bound reached. Each is counted apart.
- A worker that ended: the engine plays on from `READ`, as today. A record not whole, or a pointer in no
  table, is the same.

## Who writes what

| Cellar's side | Direct3D's side |
| --- | --- |
| the reader in the crate: the next whole record, `READ`, zeros, the start over, the sleep | the record lengths checked, what each record does, the objects by pointer |
| places: `now`, `passed`, the wait for one, the list of what waits | the words in `seam/block.js`, and who puts what on the list |
| the worker's opening of the space, and holds there; runs told by where they lie | the record of an Unlock; storages by place in `seam/routines/locks.js` |
| the bell between the two | the `HOST` record, as it goes with the calls |
| a gate of the reader alone: two threads, seeded, the reader stopped at any word, the ring started over under it, a process or a worker ended in the middle | the seeded programs of `replay-contract.itest.js` by this way, and its sabotages |

## In what order

1. The crate's reader and places, with their gate. The engine's own `take` goes over to it: one reader,
   still on the engine's thread, and the code in JavaScript goes.
2. The worker opens the space.
3. Both sides read: the engine plays as today, the worker reads beside it and compares. Nothing is drawn by
   it.
4. The worker draws by what it read; the engine sends only what crosses, and the list of places is used.

Steps 1 and 2 change nothing a program sees. Step 3 says in a game whether 4 is right, before it is.

## Open

- What a second opening of a space costs the run, and each `hold`: not measured.
- Whether the worker, the busier thread in some games, has the time for what it takes over: it plays the same
  records today, so none is added but the holds.
- Whether a device's lock is still needed by the reader. It reads only whole records, so it should not be.
