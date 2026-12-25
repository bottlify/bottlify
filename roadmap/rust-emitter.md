# The emitter in Rust

**Status: an experiment, 2026-12-25; built for 32 bits in part (`modules/cork/src/emit-rust/`) and off
by default.** Under `emitRust` a translation worker asks it first, and the JavaScript takes what it
leaves. The numbers below are the first trial's, of the integer part alone. Whether it lands is the
owner's decision.

## What the trial showed

The integer part of the 32-bit emitter, from a region's bytes to its module, under the plainest
options. The modules are the JavaScript's byte for byte: 316 corpus regions, 4,150 seeded programs
(`emit-rust.itest.js`). Over 860 regions (`tools/bench/emit-rust.mjs`, five runs; 4-core Linux x64,
node 24.24, bun 1.4.5):

| | JavaScript | Rust |
| --- | --- | --- |
| V8, ms a region, cold / warm | 1.18 / 0.96 | 0.20 / 0.14 |
| JavaScriptCore, ms a region, cold / warm | 1.42 / 0.66 | 0.21 / 0.12 |
| V8 heap a region, warm | 65 KB | 0 |
| WebKitGTK: what goes with the worker, less an empty one's 22 MB (three runs) | 127 MB | 10 MB |
| of it pieces the engine gave out, less an empty one's 17 MB (one look) | 90 MB | 1 MB |

The JavaScript's pieces are records of FTL code 39 MB, cells 28, first tier 14, DFG 12, bytecode 4;
its machine code is 8 MB more. The Rust is no shorter: 7,700 lines of code for 8,300.

## In the guest's memory

Answered by the trial. The module is position-independent and imports the shared memory, as the
interpreter's tier does: 62 KB of statics, a stack and the tables' room lie where it is placed, and
the code is read where it lies. The same bytes at the same speed. Two things are open:

- **One look at a byte.** Another thread may write the code as it is read. `live-bytes.js` gives the
  decoder and the hash the first value seen; the trial reads twice. The bytes are to be copied once
  as they are met, and everything after that reads the copy.
- **The room.** A worker's is 1 MB: 134 KB of statics and stack, and tables of up to 544 KB for the
  regions of the corpus. In 512 KB 49 of 1,036 would be left, and larger regions are to come.

## The build

`rustc` 1.100.1, stable, no crates, `--experimental-pic` of its linker (the C tier rests on the
same). The bytes are committed with the sources' SHA-256, which a test compares; two folders on
one machine gave the same bytes. To do: pin the compiler in a `rust-toolchain.toml` beside the
sources, and a CI job that builds again and fails on a difference. CI does not rebuild the C tier
today. That another machine makes the same bytes is not checked.

## The layers left

Lines are those of code the emit corpus runs, by V8's coverage, but where a whole file is named.
Each layer lands alone.

| | Layer | JavaScript | What it reads of the runtime |
| --- | --- | --- | --- |
| 1 | The product's options: hash, return stack, loose stacks, one run, placed | about 1,000 | the layout's fields, the feature set |
| 2 | The other integer operations: `mul`, `div`, `setcc`, `cmovcc`, bits, strings, `cdq` | about 300, more the corpus does not reach | nothing new |
| 3 | The batch: several regions a module, the second forming, leaves shared | 254 + 201 + 70 (files) | what ran, granted pages, call targets, stops, bases |
| 4 | The summary and the store's records | 265 + 58 + 136 (files) | nothing; it writes words |
| 5 | x87 and MMX | 1,900 run, 3,300 in the files | the x87 state's places, the NaN's sign |
| 6 | SSE | 640 run, 1,800 in the file | `mxcsr`, SIMD or not |
| 7 | 64 bits | 1,050 past what 32 bits run; spaces over 4 GiB not counted | the space's size, the code's base |
| 8 | Locked, the C runtime's routines, copy loops | 1,300 in the files | the lock's word, `gs`, the undo log |

Layer 1 is first because no region of a program is emitted under the plain options: until it lands
nothing of the Rust can serve. Layer 3 turns the closures forming is given into tables it reads;
then one call crosses a batch, where the trial crosses once a region. Layer 5 is the hardest: state
carried between blocks, and the most rules a line.

## How each layer lands

- The Rust answers which regions are its own; the rest go to the JavaScript, as in the trial.
- The gate is the trial's: every corpus region taken and seeded programs of the layer's operations,
  bytes and summary alike. The count it must take is raised with each layer and never lowered.
- **Until the last layer a thread that meets both kinds pays for both emitters.** The tab's memory is
  won only when the JavaScript is not run at all. The speed is won layer by layer.
- With the last layer the JavaScript goes, and with it the gate's reference. A corpus of regions and
  their digests, made by the last JavaScript, is to be kept in its place.

## What must be settled first

- **The window plan's limit.** The JavaScript drops a region's plan when its own tables pass 256 KB,
  so its output hangs on its memory. The Rust leaves regions over 1,024 instructions. The rule is
  to be said in the region's instructions, in the JavaScript first.
- **Constants written twice.** The opcode map and the helpers' fingerprints are generated from the
  JavaScript. The state block's offsets, the page flags and the frame bits are by hand in the
  trial, and are to be generated too.
- **Diagnostics.** Block profiles, marks and the expansion's notes are the JavaScript's, asked for by
  a build. Which of them the Rust keeps is not decided.

## What stays in JavaScript

Messages, the store, compiling and instantiating, publishing, and the choice of what to relink.
What of these could follow, and at what price, is [runtime-in-wasm.md](runtime-in-wasm.md).
