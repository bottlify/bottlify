# The worker reads Direct3D's ring: the reading side

Status: proposed 2027-01-02, no code. By reading alone; what is not measured is said so. It fills in one
step of [`one-ring-d3d9.md`](one-ring-d3d9.md), "The last step: the worker reads the ring": how the worker
reads, and when what a record names may be given back or written over. Direct3D 9 first, 8 and 7 by the
same code, both widths from the first commit.

## What stays as it is

The routines write as they do (`seam/routines/command.js`). A record's length is its last store, an
`xchg`, over zeros: so a thread that reads a length finds the record whole. What is read is made zeros
again. The head goes back to the start by one compare-and-swap, from where it was read. The ring is
pinned for the device's life. All of that holds for a reader on another thread; today it is the engine's.

## The words, in the device's block

| word | who writes | what it says |
| --- | --- | --- |
| `COMMAND_HEAD` | routines, and the reader as it starts over | as now |
| `READ` | the reader | the bytes taken and done with, in this round |
| `ROUND` | the reader | how often the head went back: odd while it does |
| `READ_SLEEPS` | who waits | how many sleep on `READ` |

**A place** is the round and a byte in it. `now` is the head with an even round read before and after it the
same. `passed(place)` is a compare. Nothing else is asked of the reader by anyone.

## What waits for a place

One list a device, in order, the engine's: a place and what is to be done once the worker passed it.
It is looked at where something is wanted of it: room in the heap, a storage for a DISCARD, a lock.

| what | its place | until then |
| --- | --- | --- |
| an object let go of: its block, its memory, its pointer's entry in the table | `now` as the last holder lets go | the pointer is no other object's |
| a storage a DISCARD left | `now` at the lock | the lock takes another; with none free it waits for the oldest |
| a plain lock, UpdateTexture, UpdateSurface, or a write with no lock, over what may be unread | `now` if the buffer is bound, else when it was last unbound: a word of its block, written by the routine that binds another | copied aside, or waited for, as today with a lend |
| NOOVERWRITE | none | it promised |

The bytes that wait are bounded as the stash is, 16 MiB or less. Past it the program waits for the oldest.

**Counted by the stand**: no draw's bytes were written over before they were read in 119,725 reads of Call of
Duty 4 and 103,828 of a second game; in Crysis one buffer, by an honest NOOVERWRITE. Who breaks the promise is
found as `one-ring-d3d9.md` says, is said aloud, and that buffer is lent for the rest of the run.

## Calls that cross

Two rings have one order only if each names the other's place.

- A call of the host's goes into the engine's ring with the place it comes after. The worker plays the
  guest's ring up to there, then the call.
- Before the engine lets the program go on, it puts a record `HOST` with that call's number into the
  guest's ring, under the device's lock. A worker that meets it has made that call already, or waits for it.

So neither side guesses, and a record written after `CreateTexture` returned is never read before it.

## Reading, sleeping, and what is out on the disk

- The worker reads the ring where it is pinned, and a buffer's bytes by `Space::hold` of the crate, a frame at
  a time, let go of as the draw has copied them. A frame out on the disk is not held: JavaScript's `pin`
  brings it back. For that **the worker opens the program's space**, which it does not today.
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
| the worker's opening of the space, and holds there | the record of an Unlock; storages by place in `seam/routines/locks.js` |
| the bell between the two | the `HOST` record, as it goes with the calls |
| a gate of the reader alone: two threads, seeded, the reader stopped at any word, the ring started over under it, a process or a worker ended in the middle | the seeded programs of `replay-contract.itest.js` by this way, and its sabotages |

## In what order

1. The crate's reader and places, with their gate. The engine's own `take` goes over to it: one reader, still on
   the engine's thread, and the code in JavaScript goes.
2. The worker opens the space.
3. Both sides read: the engine plays as today, the worker reads beside it and compares. Nothing is drawn by it.
4. The worker draws by what it read; the engine sends only what crosses, and the list of places is used.

Steps 1 and 2 change nothing a program sees. Step 3 says in a game whether 4 is right, before it is.

## Open

- What a second opening of a space costs the run, and each `hold`: not measured.
- Whether the worker, the busier thread in some games, has the time for what it takes over: it plays the same
  records today, so none is added but the holds.
- Whether a device's lock is still needed by the reader. It reads only whole records, so it should not be.
