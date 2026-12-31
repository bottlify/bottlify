# Cellar in WebAssembly: the count before the first piece

A count, nothing built. The product's JavaScript is to become only what a browser cannot be asked for
otherwise, deciding nothing. Graphics and cork go first, then the processor's glue and Cellar. A piece
of Cellar moves where it is no worse: the same answers, time, tab, and bytes of module a thread.

## What was counted

Doom 3's demo on a stand, `game/demo_mars_city2`, WebKitGTK 2.52.6, a 4-core Linux VM, some 32 frames a
second, one run each, December 2026: what WebKit keeps of our compiled functions at 300 s
(`webkit-functions.mjs`), calls by a counter at the head of each of Cellar's functions (120 s of play),
garbage from `webkit-made.mjs` (100 s of play). Records are FTL's and DFG's; DFG's are a floor. The
stand's GPU and disk are not a browser's: copies by the graphics thread and the disk's side of the
cache are theirs in part. The Sims 2 is not counted: it does not run on the stand.

| Part | Records, MB | Calls a second | Leaves for the browser |
| --- | --- | --- | --- |
| rings, links, channels, lending (`ring`, `link`, `channel`, `lending`) | 2.8 | 66 500 | a wait with no thread to sleep; a link calls the handler it names, a function of JavaScript |
| bells and turns (`bell`, `lost-turns`) | 1.3 | 28 600 | `waitAsync`, `setTimeout`, a port: a third of its records are of such functions |
| the cache's keeper and reader | 2.6 | 20 400 | the disk, by the host's functions; half of the reader's records are in functions with a promise |
| room by powers of two (`buddy`) | 1.2 | 4 300 | never |
| frames and their table | 0.7 | 85 500 | the disk, for a page that is not there |
| pages | 0.5 | 8 300 | the memory's growth |
| owners, names, quiet reads (`shared`, `identity`, `quiet`) | 0.7 | 110 200 | never, but for one notify |
| tables (`table`, `seqlock`): the kernel's handles and keys more than figures, which are 11 000 | 0.2 | 177 600 | never |
| copies within a run (`same-memory`) | under 0.1 | 209 900 | never: 23 000 copies a second, nine calls each |
| all of Cellar | 11.3 | 750 000 | |

By the text of each function alone, not of what it calls: 7.7 MB of the 11.3 is in functions that
touch only words, 1.9 more in such that may throw, 0.7 in such that make views or ask the clock, and
some 1.1 in such that wait, promise or post.

**Garbage is not what WebAssembly takes.** Of what Cellar's functions make in play, some 90 KB a second
is waits and turns of an event loop: a promise and its answer for each `Atomics.waitAsync`. That stays
for as long as a thread may not sleep. Links and channels make some 36, the cache some 19. These are by
a function's name, and names shared with the engine's own functions are left out (47 KB more).

## What this says

- **Not frames and pages first.** They are where the state is plainest, and 1.2 MB of the 11.3.
- **`buddy.js` is the first piece to try**: 900 lines, words in, words out, no exit, 1.2 MB of
  records, and a model to hold it to. It is called 4 300 times a second, so a crossing each is no price.
- **A ring's record next**: a place taken, written, given over; read, let go. Its waits stay outside:
  the call answers that there is no room, and JavaScript waits.
- **Not one call at a time.** `cellOf`, `ownWord`, `foursOf` are tens of thousands of calls a second of
  a few words each: a crossing for each would be a loss. They move inside the loop that calls them, or
  not at all.
- **Calls are not time.** See below: what is called most costs next to nothing.

## What the calls cost

Both engines put such small functions in place where they are called. One call by itself, node 24 and
Bun 1.5 (JavaScriptCore), ns: a table's `get` 24-33 and 22, `add` 6-16 and 6-12, `set` 18 and 16, a
quiet section entered and left 69 and 57, a copy of 64 bytes within the run 65 and 52, of which the
copying itself is 27 and 16. By the calls above that is 0.14 % of the engine's thread for tables and
quiet sections, and 0.08 % of the graphics thread for what a copy costs besides copying.

The same in a profile of Chrome, Doom 3, two executors, 27 s of play, of the time a thread works (its
sleeps and wakes apart):

| Thread | Cellar in all | Its most |
| --- | --- | --- |
| the one the game's main thread runs on | 0.9 % | none above 0.2 % |
| the engine's, which also draws here | 7.0 % | bells and turns 3.4, copies 0.8, cleared bytes 0.5, quiet and owners 0.7, tables 0.3 |

So counting in numbers of a function's own, to hand over once a turn, has at most some tenths of a
percent to win. What is seen in that profile is elsewhere: the game's thread slept 3.7 s of the 27
waiting for the engine's thread to answer a call of the host (`waitForAnswer`), and waking another
thread took 0.37 s of it.

## What stays in JavaScript, and why

| File | Until a browser gives |
| --- | --- |
| `bell.js`, `lost-turns.js`: the waits of a thread that may not sleep | a wait in WebAssembly for a thread with an event loop (`waitAsync` is JavaScript's) |
| `memory.js`, `memory64.js`: a run made, opened, handed on, ended | shared memories and workers made from WebAssembly |
| `arena.js`, `spans-grown.js`: growth alone | nothing: `memory.grow` is an instruction, but every thread's views are JavaScript's to make again |
| `link.js`: the call of a handler; `channel.js`: a promise's answer | handlers that are WebAssembly themselves, one by one |
| `text.js`, `codec.js`, `bytes.js`: strings, objects and views of a caller's | callers with none |
| the public API over all of it | the same |

A thread that may sleep needs none of the first row: `memory.atomic.wait32` is there.

## To be measured with the first piece, by turns

Records and the time of the path in WebKit, garbage, the tab, bytes of the module in each thread that
has it; both sides over one memory from several threads at random, 32 and 64 bits, the order of the
words no weaker than JavaScript's.
