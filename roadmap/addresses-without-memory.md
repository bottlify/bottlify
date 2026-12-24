# Addresses without memory

Status: plan, no code, 2026-12-24. Every number was measured on this date unless it is marked
*estimate* or *not measured*; the conditions are in [How it was measured](#how-it-was-measured).
The code is Cellar's to write. A throwaway prototype and a gate lie beside this page as
[a patch](addresses-without-memory.patch) over Cellar `06dab4e`.

A 32-bit process's memory is found by a constant, 1.2 to 1.45 times faster than by the frame
table, only where the bottle's RAM has a place for each address a program uses: from 512 MiB up.
Wanted: a window as long as the program's addresses in a bottle of any size, with as many pages
taken at once as the bottle has.

## Open questions

1. **Windows, before any code.** By the source, *not measured*: V8 grows a wasm memory in place by
   setting permissions over its new length, which Chrome on Windows does by `VirtualAlloc` with
   `MEM_COMMIT`, and the footprint it reports there is the process's private bytes. A length of
   2 GiB would then be a tab of 2 GB in a player's eyes, and this shape does not fit Windows. It
   waits for a memory grown and not written to be measured on one. On Linux (Node 24.22) a shared
   memory grown to 2176 MiB adds 0.2 MB resident and nothing to the system's commit.
2. **A program that pages hard** gains little. Whether it is slower than by the table is
   *not measured*; it must not be.
3. JavaScriptCore pays for a memory's length, so it stays as it is (`flatBytesOf`).

## The shape

The account gets as many pages as there are addresses: 128 MiB and the window's 2 GiB, 34,816.
Only the RAM's number may be taken at once: the count of charged pages (`H_CHARGED`) begins at
addresses less RAM, as if so many were charged for good. That start is a word of its own, which
the repair counts from. Homes lie where they do now.

## The bound

A page once written stays the tab's: Chrome 158 and Node 24.22 refuse `memory.discard` (encoded
by hand from the proposal). So one word counts the pages ever written, and its bound is the RAM
and 5 %.

- Below the bound every frame has its home.
- At it, a home written before is still taken. One never written is not: the frame goes to a page
  written and free, flagged, as a frame astray is today.
- Everybody else takes a page written before first. At the bound the cache takes no new one: it
  cools a body. What never moves may pass the bound.
- A frame astray whose home was never written is not tried again at the bound, and puts no other
  out: two went back and forth so.

Pages ever written, in % of a bottle of 256 MiB, and looks that found the frame off its home:

| Program | By the table | Homes, no bound | Bound of 5 % | Astray |
| --- | --- | --- | --- | --- |
| ten levels loaded and freed, lowest address first | 84 | 77 | 77 | 0 |
| random frees and commits, holds 187 MB, 3 seeds | 99-100 | 115-119 | 105 | 0 |
| the same, holds 217 MB, 3 seeds | 100 | 129-131 | 105 | 3-6 % |
| the same at ever new addresses, holds 158 MB | 100 | 813 | 105 | 38 % |
| holds 410 MB, so it pages | 100 | 161 | 105 | 28 % |

With any frame astray every read tests its page's flag: whole programs then take 0.84 of the
table's time, against 0.76 with no test (`771dca954`). So two thirds of the gain stay, and the
window is not given up at the bound. A region that keeps missing goes to the table by itself.

Doom 3's demo, 200 s, one run each: in 512 MiB 3359 frames ever had a page and 3359 at once; in
256 MiB 3090 and 2692, of a run that stood still at 594 frames shown. Its addresses alone stay
under the bound in both; the cache and the tables come on top.

## What else changes

- **Who takes a page's number for one under the RAM.** `pages.js`: `framesMost`, `commit`'s
  "near", `share`, a limit above the count as "there is a page file", the repair's recount.
  `memory.js`: `H_HOT`, the head's sizes, the runs' records.
- **Two walks that grow**, to be cured in the same change. The clock steps over every address: the
  paging program took 293 ms by the table and 668 with homes, part of it maybe the window's own.
  It should walk used words. A take searches 12 to 13 us, against 2 in a window of today with
  room: it needs a hint.
- **Words for the addresses**: about 0.5 MB more a run, 0.4 to 0.5 MB more a process.
- **Other processes** read by the table and take pages written before first.
- **In core**: `flatBytesOf`, its tests, `docs/architecture/cork.md`, the decision A340.

## Gates

`written-bound.itest.js`, in the patch: two spaces of two threads each, a cache beside them, four
programs of three seeds. Pages written never pass the bound, every read by the table and at home
is what was written, the tables are true, and the count is what the pages say. It fails with no
bound and with a frame astray not flagged.

It does not catch a count looked at and then added in two steps, nor one not made anew after a
death. Those need tests that stop a thread at each step, as `pages.test.js` has. Wanted besides: a
take under 3 us, and the paging program no slower than by the table.

Its program that ends a thread fails now and then with today's Cellar too: 3 of 14 runs, 1 of 40
and 2 of 45; with the prototype 1 of 14. A live thread waits a second for a dead one's account
lock while it holds its space's lock, and a third, with the same second as its bound, throws
`LockHeld`. That is a fault of its own, cured in Cellar
`741cc06`.

## How it was measured

Node 24.22, Linux, 4 cores, a machine shared with other work; one run a cell but for the seeds.
Made programs over Cellar's own frames, 32 MiB of cache beside them (cooled away in the program
that pages), the page file a stand-in in memory. A take: the median of 9 rounds of 20,000. With
its option off the prototype passes Cellar's tests of frames, window and memory; five of
`pages.test.js` fail, which name the account's words and its length by number: the prototype
adds a word.
