# What goes between the engine and the graphics worker, in Rust

Status: step 1 done as far as it pays, the order of the rest changed by what it measured (below). 2027-01-02. By [`wasm-to-wasm.md`](wasm-to-wasm.md) (who calls whom, who sleeps
where) and [`ring-read-in-place.md`](ring-read-in-place.md) (a run read where it lies), which are done or agreed.

**The aim:** a record is written by the engine's core and read by the worker's with no JavaScript between: its place in
the ring, what it holds of memory, the bell, the worker's sleep. JavaScript opens the worker, hands it its canvas and
port, and makes the calls of WebGPU and waits for their promises.

## What it costs now

`gl-ring-draws.mjs --rust --dynamic --models 8 --ring place --frames 120`, node 24, V8's profiler each 200 us, one run on
a machine with other work on it, its setting up counted in; shares of our own code's time, the bench's left out.
Direct3D's bench does not read in place yet, and a game was not profiled since: **not measured**.

| of the engine's thread | share | | of the worker's | share |
| --- | --- | --- | --- | --- |
| `replay.js` | 14 % | | the core in Rust | 71 % |
| `channel.js`, `wire.js` | 7 % | | `device.mjs`, `bridge.mjs`: WebGPU | 14 % |
| lends and holds (`lending.js`, Cellar's, `page-holds.js`) | 9 % | | `channel.js`, `wire.js`, `replay.js` | 6 % |
| room and bells in Cellar's JavaScript (`spans.js`, `bell.js`) | 7 % | | lends, `in-place.js` | 2 % |

**Measured since, step 1 done** (`hot-js.mjs`, node 24, a stand-in GPU; three runs each way): one record a run in
place of three, a path of its own in `replay.js`, and our JavaScript's share is as it was, within the noise:

| thread | was, % | is, % |
| --- | --- | --- |
| OpenGL, engine | 46.5 to 47.5 | 47.7 to 48.8 |
| OpenGL, worker | 16.8 to 18.2 | 16.1 to 17.2 |
| Direct3D 9, engine | 60.4 to 61.6 | 61.3 to 65.0 |
| Direct3D 9, worker | 45.4 to 50.0 | 35.9 to 49.0 |

`gl-ring-draws.mjs --rust`: 0.73 to 0.92 us a draw of 64 a run before, 0.63 to 0.87 after, a run of it at 1.34. So
what a run's record costs is not where the time goes, and Rust that wrote its words would be one more crossing for
numbers JavaScript has: the record is written by JavaScript till what it holds is Rust's. Of a Direct3D 9 frame's
engine, `replay.js` is 12.8 % still, lends 4.8 %, `shadow.js` 3.3 %, `page-holds.js` 1.9 %: what its draws read.
**So step 3 comes next, for Direct3D 9**, then the worker's loop.

**Step 3, its first part, done for Direct3D 8 and 9:** a storage the program writes is looked at whole once a run, and
the ring's walk in Rust takes from its sets what each draw reads (`walk-rust`, `system/byte-spans-rust/set.rs`). Of
`d3d9-level`'s draws 15 a frame are made in JavaScript, of 96; playing a run is 11.5 to 11.8 % of the engine's
thread, of 16.2.

**Its second part:** the unlock of a dynamic buffer hands nothing on, each draw says what it reads; a lock of
NOOVERWRITE and its unlock are not sent at all. Any other lock is: the played side gives the draws after it a buffer of
their own. What the unlocks handed on was 142 KB a frame, and is under 200 bytes. Both parts together, 18 pairs of runs
by turns: 20 % more frames (give or take 7), our JavaScript's share of the engine's thread 56.4 % of 61.1, of the
worker's 40.2 of 44.1.

## File by file

| file, lines | hot | goes to | stays |
| --- | --- | --- | --- |
| `replay.js` 4741 | the record of a run; what a draw reads of each buffer; numbers of objects | steps 1, 3, 4 | nothing |
| `channel.js` 2080 | a batch's place, room, the bell; the receiver's walk; fences | 1, 2, 5 | a lost worker, said |
| `wire.js` 1478 | a call's values, coded and read | 4: each call a record of words | nothing |
| `ring.js` 1054 | all | 1: `ring.rs` of Cellar's crate has it | nothing |
| `lending.js` 1103, `in-place.js` 967 | a lend, a hold, a place read | 3: `Space::hold` | nothing |
| `worker.js` 1836 | its loop, its sleep | 2 | opening, canvas, promises, frames shown |
| `connect.js` 1147 | nothing | | all but what the steps empty |

## One form of a record, for every API

Words, little endian, a multiple of 8 bytes: `bytes | kind`, `root`, then the kind's own. The bytes' word is stored last.

- `RUN`: the ring's first byte and its reader's words (as words of memory), from, to, how many draws are marked; then two
  words each: at which word of the run the draw's record begins, and its mark (1 the worker has this list, 2 take it from
  the record). The core that plays the run writes them as it goes (`play_ring`, `ring_words.rs`). **One record, written
  after the engine played the run**: the worker plays it, then says it is read. `LIES` and `THROUGH` go.
- `READS`: before its `RUN`, what its draws read where it lies: place, length, a list of them.
- `CALL`: the object's number, the method's, words. What is long lies in the run's memory, by place and length.
- `ANSWER`: a place in memory the worker writes and rings.

## In what order, a step a commit

Each step takes the old way out of the package; it stays as a fixture, the reference of the gate: seeded programs by the
old way and the new to the same calls of the GPU (`replay-contract.itest.js`, `gl-threads-contract.itest.js`), a worker
late, a worker that ends, memory short; and three faults made on purpose, each found. Both sides play by the cores in Rust,
as a package does, and each draw's vertices, as the GPU has them, are held to what the program wrote: two ways that
play by one core may be wrong alike.

1. **`RUN`**, done, by JavaScript on both sides yet (above), for OpenGL and Direct3D 7 to 9. What was to come: A crate of the graphics over Cellar's `ring` and
   `bell`: `run_sent(...)`, called by the core that went over the run (`markRing` in Rust calls it itself), and its
   reader. Takes the most off: on the engine, a run leaves with one call and no object made.
2. **The worker's loop.** The next record is taken in wasm, a `RUN` played by the core through the one table, a `CALL`
   handed to JavaScript. Asleep in `memory.atomic.wait32` only with no promise due; else as now.
3. **What draws read.** One look a run at each storage, not one a draw; `READS` written, held and let go of by Rust.
   Lends are left to what no ring carries.
4. **Calls by record**, an API at a time as its device's core is in Rust; `wire.js` goes with the last.
5. **Answers, fences, pictures read back**: words in memory and a bell.

## Who does what

Cellar's session: the crate, steps 1 to 3 and 5. GLSL's session: `markRing` and the kept lists, calling `run_sent`.
Direct3D 7 to 9's and 10 to 11's: their calls in step 4; until then their runs go as `RUN` too, by step 1.

## Open

- A `RUN` after the play starts the worker no later: the record before it was held open till the play's end too.
- The ring of calls holds both forms while steps 1 to 4 go on: the kind tells them apart, and the old reader meets none.
