# Cork in Rust

**Status: a plan and an inventory, 2026-12-30, on 6e9c0e1eb9; steps I1 to I6 are done but for the unwinder's reader.** The owner decided that what is under load moves
to Rust and wasm, and that JavaScript keeps the glue between threads and the interface. It goes before what
[runtime-in-wasm.md](runtime-in-wasm.md) concluded, whose list of what must stay and of the crossings a batch
leaves is used here. Numbers are lines of files as they are, comments and all; none is a measurement of speed.

## Where it stands

| Where a file goes | How much |
| --- | --- |
| Rust | 88 files, 26,725 lines |
| stays: the glue | 40 files, 8,730 lines |
| tests only: the reference the gates hold the Rust to | 51 files, 50,731 lines |
| goes: nothing takes its place | 17 files, 17,470 lines |

A thread that runs a program loads 126 files of cork, a translator 68 (`thread-loads-baseline.json`). The
interpreter is 7,155 lines of C beside them, in five builds.

**The glue** is what no wasm can do: `WebAssembly.compile`, `Module`, `Instance` and `Table.set`; workers and their
messages; promises and turns; `Math` and the clock; settings; and a report, which reads the tables when asked.
It decides nothing: which address is translated, when, as what, what is published and what is let go are the Rust's.

## The steps

Each lands by itself, and each has its gate before it is the product's: the same seeded programs and the
processor's corpus down both, every answer, register, flag, byte of memory and count of instructions compared.
The C and the JavaScript stay as the reference in the tests and leave the package.

| Step | What | Its gate | What leaves the package |
| --- | --- | --- | --- |
| I1 | the interpreter in Rust: 32-bit integers, over `decode.rs`; outside the product | the integer suites of `interp-wasm.test.js`, both tiers | - |
| I2 | strings, locked instructions, the state's rare ones | the locked and string suites, two threads | - |
| I3 | x87 | `interp-wasm-float.test.js`, bit for bit | - |
| I4 | MMX and SSE | the same, and `interp-wasm-forms.test.js` | - |
| I5 | long mode; a space past 4 GiB; a memory64 | `interp-wasm64.test.js`, `interp-wasm-space.itest.js`, both corpora | - |
| I6 | the Rust is the product's interpreter | all of the above, and the speed of `bench/micro` no worse than the C's by over 5 % | the C's five builds, the unwinder's two |
| E1 | the package has no JavaScript emitter: `emitRust` is `'alone'` alone, a thread with no workers translates by the Rust too (`translator-here.js`) | the byte gates, which stay | the emitter, the forming, the models |
| S1 | no translation store ([no-translation-store.md](no-translation-store.md)) | the runtime's suites without it | the store, its records and their packing |
| E2 | the module of helpers built by the emitter in Rust, and the places of the state told by it | the same bytes as today | the encoder and what defines a helper |
| R1 | the tables: entries, candidates, the queue, a region's facts | seeded calls on both, the words compared | their JavaScript |
| R2 | page flags and stores into code | programs that write their own code, on several executors | |
| R3 | a region's record a row; judged and entered in Rust | the same, and the entries and flags compared | |
| R4 | what is formed, when, and in which variant | the batches asked for, in order | |
| R5 | a batch asked and answered from Rust to Rust | the modules' bytes | the formats' JavaScript halves |
| R6 | regions moved to larger modules, or formed again | the modules' bytes, and what is let go | |
| R7 | the counters are the Rust's words, and the reports read them | the reports compared | |

The order is I1 to I6, then the runtime, then E1, S1 and E2. The runtime goes in seven parts, behind one switch,
`wasmRuntime`, off until a game says it is as good; the module is the interpreter's, one instance a thread:

1. A turn: a region entered and what it retired counted (`run_turn.rs`). Done, behind the switch.
2. The entries (R1): looked for, added, let go, their heat (`entries.rs`, `mapIn`). Done where the program's memory
   is the run's; JavaScript keeps each row's function, and its own map for a machine without a run, which is the
   reference (`entries-rust.test.js`).
3. What is hot (R1): exits by target, what was met, the candidates.
4. Page flags and stores into code (R2).
5. A region's record a row (R3), then publishing: asked, judged, entered, three calls a batch.
6. The loop of a slice, of core's `cork-host.js`: its conditions are words once 1 to 4 are. Begun: the ordinary
   rounds are `run_slice.rs` (an entry found, its region entered, its miss gone on from, code without one interpreted
   up to the next), and what they do not know is one round of the host's own, which is their reference
   (`every-mode.itest.js`: the same programs, counted to the instruction). An exit is counted there too, and so are
   the slice's last region, a start the host waits to form and an ask it put off: in Doom 3's first 110 s, one
   executor, 436 thousand calls made the rounds of 338 thousand slices, where 1,177 thousand did. A loop of Rust's
   own may run the slices: the host opens and closes it once (`openSlices`), within it `run_slice` looks at the words others write,
   and is the host's to go on with where one changed or a round is not its own (`goOnSlice`); `switch_to` changes the
   thread. Nothing calls them yet but their gate (`slice-threads.itest.js`). Left: who calls them, a space of two
   code blocks, and a run partly in its page file.
7. Variants, relinking (R4, R6).

JavaScript calls in; the wasm calls out for what it does now alone: a trap, a port, `cpuid`. A wasm64 build has no
turns: the regions' table is of 32-bit places, and such a module names one of 64-bit ones.

## The interpreter

`emit-rust/run*.rs`: one text for both widths and both memories, where the C has a build by macro for each. An
instruction is read by the translator's `decode.rs` and kept as a record in the run's memory, 2^14 of them: 512 KiB
an executor for 32-bit code, 768 KiB for long mode's. A step compares the instruction's bytes with those the record
was made of, so that no store into code has to drop one. Records lie in the order their instructions first ran, a
ring, and a word an address says where one is when another way is taken. One place an address, as it was at first,
spread them over 128 bytes an instruction, and in Doom 3 the interpreter took longer than the C's, 1.8 and 2.1 s for
1.5, while it was a third faster on every bench: they ran hot loops. `--cold` of the bench shows it now.

It is held by the suites of `interp-wasm*`, both processor corpora among them, and to the one in C by
`interp-c.itest.js`, the 40 programs of `bench/micro` over both in either memory: the same registers, flags, memory and
count of instructions, and no form left to JavaScript but `cli` and `sti`, which the C leaves too. In two things it
answers sooner than the C, as the processor does: a `lock` before a register is #UD at once, and a nop's worth of
prefixes past four is run.

`bench/interpreter/run.mjs --against c`, medians of 15 runs, a virtual machine (Xeon 2.10 GHz, 4 cores, node
24.24.0; its noise reaches a third between runs): the geometric mean of its programs is 0.67 of the C's time at 32
bits and 0.69 at 64. Lua takes 0.75 and 0.83, x87 arithmetic 0.82, scalar SSE 0.48. Calls among 4,096 functions take
1.6 to 3.1 times the C's: half of their instructions have no record any more when they are met again and are read
anew, some 45 ns each where the C runs a whole one in 15. In Doom 3's demo, to its level and 70 s in it, that is 1.1 to
3.4 % of what is interpreted, and the interpreter's time over the load is 1.17, 1.20 and 1.49 s for the C's 1.16, 1.38
and 1.51 (three runs each by turns, two executors, 512 MB, no GPU, Chrome 159 with its profiler on).

## What is not known

- What a crossing costs where a decision is a call into wasm: R1's first measurement.
- How the engine of Safari runs an interpreter's loop of this shape. To be run in a WebKit where one can be had.
- How a game stands: there is no stand now, so speed is judged on the benches of the tree alone.

## Every file

*Hot* says how often it runs; *by* which thread loads it (`game`: one that runs a program). "-" as a step: it stays as it is.

| File | Lines | What it does | By | Hot | Goes to | Why | Step |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `interp-wasm-space-m64.bytes.js` | 2,512 | the C, a space in a memory64 | game | each run | nowhere | the C as bytes; the Rust builds are read as files, as the emitter is | I6 |
| `interp-wasm-space.bytes.js` | 2,355 | the C, a space past 4 GiB | game | each run | nowhere | the C as bytes; the Rust builds are read as files, as the emitter is | I6 |
| `interp-wasm-m64.bytes.js` | 2,320 | the C, 32 bits in a memory64 | game | each run | nowhere | the C as bytes; the Rust builds are read as files, as the emitter is | I6 |
| `interp-wasm64.bytes.js` | 2,310 | the C, long mode | game | each run | nowhere | the C as bytes; the Rust builds are read as files, as the emitter is | I6 |
| `interp-wasm.bytes.js` | 2,204 | the C, 32 bits | game | each run | nowhere | the C as bytes; the Rust builds are read as files, as the emitter is | I6 |
| `interp-wasm.js` | 381 | The interpreter tier in wasm, over cork's own memory | game | each run | glue | makes and enters the module; its build choice and settings stay | I6 |
| `instruction-reader.js` | 72 | what the interpreter's module says of an instruction, as an object | game | a fault | glue | a call into the interpreter's module | - |
| `emit/region.js` | 8,543 | A region becomes one wasm function | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `emit/integer.js` | 5,447 | The general-purpose instructions, each as a few wasm operations on the region's locals | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `emit/x87.js` | 5,046 | x87 in a region | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `emit/memory.js` | 4,097 | Memory access in translated code | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `region.js` | 3,998 | A region | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `emit/simd.js` | 2,888 | SSE and MMX | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `ir-simd.js` | 2,033 | MMX and SSE in the evaluator (plan step 5.2, the family order of `emit/simd.js`) | - | no | tests | the model the corpus judges; no thread of the product loads it | E1 |
| `ir-x87.js` | 1,741 | x87 in the evaluator (plan step 5.2, the family order of `emit/x87.js`) | - | no | tests | the model the corpus judges; no thread of the product loads it | E1 |
| `ir.js` | 1,597 | The pure model of what an instruction does | - | no | tests | the model the corpus judges; no thread of the product loads it | E1 |
| `interp.js` | 1,565 | The interpreter tier (plan step 5.2) | - | no | tests | the model the corpus judges; no thread of the product loads it | E1 |
| `ir64.js` | 1,516 | The pure model of what an x86-64 instruction does, as `ir.js` is for 32-bit code | - | no | tests | the model the corpus judges; no thread of the product loads it | E1 |
| `decode/decoder.js` | 1,303 | Bytes at a guest address -> one decoded instruction, or a refusal naming the opcode | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `decode/table.js` | 939 | The opcode tables | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `emit/crt.js` | 926 | A call to a C runtime function the dictionary knows (`helpers.js`), made as the operation it is | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `emit/locked.js` | 860 | The atomic variant's locked instructions | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `emit/workspace.js` | 680 | a translation's working tables, typed views of one range of the run's memory each translating | game, translator | a batch | tests | the JavaScript emitter's tables; the Rust has its own arena | E1 |
| `interp64.js` | 609 | The interpreter tier for long mode | - | no | tests | the model the corpus judges; no thread of the product loads it | E1 |
| `emit/copy-loop.js` | 541 | The byte copy loop a compiler makes of a freestanding memcpy, `movs; cmp; jne` back to itself, run | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `fast.js` | 504 | The interpreter's fast path | - | no | tests | the model the corpus judges; no thread of the product loads it | E1 |
| `emit/x87-stack.js` | 481 | what an x87 or MMX instruction does to the register stack | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `machine.js` | 455 | A machine of the translator's alone | - | no | tests | the model the corpus judges; no thread of the product loads it | E1 |
| `runtime/translated-once.js` | 405 | A region enters a loop or calls a short callee already held elsewhere when that saves a copy | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `helpers.js` | 398 | Compiler runtime helpers a region runs as instructions of its own | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `region-switch64.js` | 374 | The switch tables of long-mode code, as `region.js`'s `switchTable` finds them at 32 bits | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `emit/x87-track.js` | 354 | where the x87's stack is as each block of a region begins and ends, by what its instructions do to | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `runtime/summary.js` | 351 | what the runtime needs of a formed region to publish its stored translation, kept in the region's | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `emit/register-values.js` | 332 | the registers a walk over instructions follows, each against the value it began with, and what an | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `wasm/local-set.js` | 286 | sets of a region's locals as rows | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `emit/edges.js` | 268 | the edges of a region's blocks | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `emit-rust-told.js` | 214 | a region of the JavaScript's told to the Rust | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `runtime/own-forming.js` | 185 | regions formed on the thread that runs the program, by the forming in JavaScript | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `emit/low-bytes.js` | 179 | Low bytes of eax, ecx, edx and ebx kept apart from their registers | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `runtime/copies.js` | 168 | Why the live regions hold guest code more than once (`copyCauses`, a run under observation) | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `runtime/first-forming.js` | 158 | what a batch of first formings (`first-batch.js`) asks of the forming in JavaScript | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `leaf-notes.js` | 152 | what forming learns of callees over bytes that stay as they are for several regions, a batch's or a | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `emit/long-ops.js` | 148 | Which long-mode instructions the shared emitter translates at the 64-bit width (`integer.js` | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `runtime/relink-forming.js` | 142 | the forming in JavaScript of a relink's regions, as each job says it was formed (`relink-job.js` | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `runtime/first-form.js` | 133 | a region formed for the first time | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `runtime/live-bytes.js` | 110 | a guest's code read by a translator where it lies, while the program runs and may write it | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `region-module.js` | 93 | One region of x86 code as a wasm module of its own, for reading rather than running | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `runtime/seam.js` | 86 | where a region is to stop so that each side of a frame's seam runs translated | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `page-set.js` | 77 | The pages a region was formed on, a few of them, in the order met | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `runtime/built-module.js` | 65 | a batch's module built by the JavaScript encoder, as `emitJobs` has one built | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `decode/flag-word.js` | 59 | The flags an instruction's masks name, in the order of their bits in its word | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `wasm/simd.js` | 56 | The SIMD instructions the translator emits, by their number in the `0xfd` opcode space | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `elf.js` | 48 | A 32-bit little-endian ELF's loadable segments and entry, for the command line's `cork run` | - | no | tests | the model the corpus judges; no thread of the product loads it | E1 |
| `runtime/emit-built.js` | 33 | what a thread that emits and forms by itself does it by, in JavaScript | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `nan-bits.js` | 30 | a NaN moved, widened and narrowed by its bits | - | no | tests | the model the corpus judges; no thread of the product loads it | E1 |
| `index.js` | 25 | The engine the core's cpu layer loads (`engine.js`), whose thread can emit by the emitter in | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `runtime/translator.worker.js` | 18 | a translator that emits by the JavaScript | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `runtime/cork-runtime.js` | 15 | a runtime whose own thread can emit, by the emitter in JavaScript | - | no | tests | the JavaScript emitter and forming: the reference of the byte gates | E1 |
| `wasm/encoder.js` | 2,382 | The WebAssembly binary encoder | game | at start | Rust | builds the helpers' module and hands out constants: the emitter in Rust builds a module already | E2 |
| `runtime/layout.js` | 1,297 | Where the machine's state lives in the memory translated code runs over | game, translator | at start | Rust | the places are told once by the Rust and read here | E2 |
| `emit/module.js` | 829 | a region module's own parts, whatever emits its regions | game | at start | Rust | builds the helpers' module and hands out constants: the emitter in Rust builds a module already | E2 |
| `emit/flags.js` | 768 | Lazy flags | game | at start | Rust | builds the helpers' module and hands out constants: the emitter in Rust builds a module already | E2 |
| `emit/x87-helpers.js` | 432 | the x87's functions of the module every region imports (`helpers.js`) | game | at start | Rust | builds the helpers' module and hands out constants: the emitter in Rust builds a module already | E2 |
| `emit/page-helpers.js` | 299 | what the module every region imports (`helpers.js`) answers of the memory | game | at start | Rust | builds the helpers' module and hands out constants: the emitter in Rust builds a module already | E2 |
| `emit/calls.js` | 249 | a guest call out of a region made as a wasm call (`callReturn`), and the way back | game | at start | Rust | builds the helpers' module and hands out constants: the emitter in Rust builds a module already | E2 |
| `emit/bases.js` | 239 | Where a module finds its executor's state block and tables | game | at start | Rust | builds the helpers' module and hands out constants: the emitter in Rust builds a module already | E2 |
| `cpuid.js` | 219 | what `cpuid` answers | game, translator | at start | Rust | the places are told once by the Rust and read here | E2 |
| `emit/helpers.js` | 160 | The helper functions, in one module every region imports | game | at start | Rust | builds the helpers' module and hands out constants: the emitter in Rust builds a module already | E2 |
| `wasm/shared-import.js` | 147 | A module's imported memory declared shared, for a module built before the memory it links to was | game | at start | Rust | builds the helpers' module and hands out constants: the emitter in Rust builds a module already | E2 |
| `emit/exit-vectors.js` | 88 | why a region left for the host, beside its kind (`Exit` of `module.js`) | game | at start | Rust | builds the helpers' module and hands out constants: the emitter in Rust builds a module already | E2 |
| `runtime/state-places.js` | 86 | what translated code finds in an executor's state page by an offset of its own, which no field of | game, translator | at start | Rust | the places are told once by the Rust and read here | E2 |
| `emit/helper-imports.js` | 61 | what a region's module imports of the helpers (`helpers.js`), their bodies apart | game | at start | Rust | builds the helpers' module and hands out constants: the emitter in Rust builds a module already | E2 |
| `emit/hash-slot.js` | 39 | The entry hash's slots as translated code works them out | game | at start | Rust | builds the helpers' module and hands out constants: the emitter in Rust builds a module already | E2 |
| `runtime/nan-record.js` | 22 | A NaN hunt's record (`layout.nanFirst`), by offset | game, translator | at start | Rust | the places are told once by the Rust and read here | E2 |
| `decode/flag-bits.js` | 17 | the arithmetic flags and the direction flag by their bits in EFLAGS | game | at start | Rust | builds the helpers' module and hands out constants: the emitter in Rust builds a module already | E2 |
| `decode/mode.js` | 8 | Long mode, for a 64-bit program: what the decoder reads code as | game | at start | Rust | builds the helpers' module and hands out constants: the emitter in Rust builds a module already | E2 |
| `runtime/store.js` | 1,665 | The store | game | a batch | nowhere | the translation store: none is kept where the Rust alone emits (A363); what forms a region again is told apart first | S1 |
| `runtime/record-frame.js` | 967 | Translation records have a one-byte kind so a store can read old bodies alongside the ones it | game, translator | a batch | nowhere | the translation store: none is kept where the Rust alone emits (A363); what forms a region again is told apart first | S1 |
| `runtime/cache.js` | 719 | The per-bundle translation cache | game, translator | a batch | nowhere | the translation store: none is kept where the Rust alone emits (A363); what forms a region again is told apart first | S1 |
| `runtime/module-functions.js` | 321 | Regions' functions read off their batch's module | game, translator | a batch | nowhere | the translation store: none is kept where the Rust alone emits (A363); what forms a region again is told apart first | S1 |
| `runtime/shared-modules.js` | 285 | Compiled batch modules shared by every runtime handed the same translation store | game | a batch | nowhere | the translation store: none is kept where the Rust alone emits (A363); what forms a region again is told apart first | S1 |
| `runtime/cut-module.js` | 220 | Regions cut out of a batch's module, for an executor that wants a few of a stored batch | game, translator | a batch | nowhere | the translation store: none is kept where the Rust alone emits (A363); what forms a region again is told apart first | S1 |
| `runtime/stored-blocks.js` | 182 | The store's map of blocks to the regions holding them, as its record keeps it | game | a batch | nowhere | the translation store: none is kept where the Rust alone emits (A363); what forms a region again is told apart first | S1 |
| `runtime/stored-functions.js` | 169 | The functions of running regions read out of the store for a relink, which puts them into one module | game, translator | a batch | nowhere | the translation store: none is kept where the Rust alone emits (A363); what forms a region again is told apart first | S1 |
| `runtime/weak-instances.js` | 49 | instances known by a key as long as they live | game | a batch | nowhere | the translation store: none is kept where the Rust alone emits (A363); what forms a region again is told apart first | S1 |
| `runtime/named-modules.js` | 42 | how many of a store's records name each module | game | a batch | nowhere | the translation store: none is kept where the Rust alone emits (A363); what forms a region again is told apart first | S1 |
| `runtime/entries.js` | 680 | The entry map | game, translator | each exit or publication | Rust | tables of words in the run's memory, walked in JavaScript | R1 |
| `runtime/candidates.js` | 476 | what a runtime remembers of an address and an x87 top (`keyOf`) it was asked to translate | game | each exit or publication | Rust | tables of words in the run's memory, walked in JavaScript | R1 |
| `runtime/met-rows.js` | 214 | how often an address was met at an x87 top, in as many rows of words as it was made with and no more | game | each exit or publication | Rust | tables of words in the run's memory, walked in JavaScript | R1 |
| `runtime/regions.js` | 214 | The region table | game | each exit or publication | Rust | tables of words in the run's memory, walked in JavaScript | R1 |
| `runtime/queue.js` | 211 | The translator's candidates | game | each exit or publication | Rust | tables of words in the run's memory, walked in JavaScript | R1 |
| `runtime/region-facts.js` | 195 | what a running region was formed of, in one run of words | game, translator | each exit or publication | Rust | tables of words in the run's memory, walked in JavaScript | R1 |
| `runtime/record-words.js` | 167 | what translating a region gave, as 32-bit words | game, translator, ahead | each exit or publication | Rust | tables of words in the run's memory, walked in JavaScript | R1 |
| `runtime/region-words.js` | 167 | the parts of a region's words that its stored summary (`summary.js`) and a running region's facts | game, translator | each exit or publication | Rust | tables of words in the run's memory, walked in JavaScript | R1 |
| `runtime/summary-words.js` | 146 | a region's summary read (`summary.js` writes it from a region, the Rust its own) | game, translator | each exit or publication | Rust | tables of words in the run's memory, walked in JavaScript | R1 |
| `runtime/paged-words.js` | 140 | a table of 32-bit words that grows a page at a time and never moves, though the views of its pages | game, translator | each exit or publication | Rust | tables of words in the run's memory, walked in JavaScript | R1 |
| `runtime/address-set.js` | 103 | A set of guest addresses that only grows until it is let go | game, translator | each exit or publication | Rust | tables of words in the run's memory, walked in JavaScript | R1 |
| `hash.js` | 96 | The hash cork names code and keys by, written once | game, translator | a batch | Rust | arithmetic the Rust has already | R1 |
| `region-hash.js` | 86 | the two lanes a region's bytes and words are hashed in, one region at a time | game, translator | a batch | Rust | arithmetic the Rust has already | R1 |
| `runtime/word-runs.js` | 83 | runs of 32-bit words of any length, taken and given back, in pages of paged words | game, translator | each exit or publication | Rust | tables of words in the run's memory, walked in JavaScript | R1 |
| `kept-list.js` | 77 | A list filled for one region after another | game, translator | a batch | Rust | arithmetic the Rust has already | R1 |
| `runtime/page-runs.js` | 77 | pages kept as runs of them | game, translator | each exit or publication | Rust | tables of words in the run's memory, walked in JavaScript | R1 |
| `runtime/holders.js` | 70 | Which regions hold each of many things, where nearly every thing is held by one | game | each exit or publication | Rust | tables of words in the run's memory, walked in JavaScript | R1 |
| `runtime/key-set.js` | 67 | A set of keys (`keyOf`) for one batch at a time, used again by the next | game, translator | each exit or publication | Rust | tables of words in the run's memory, walked in JavaScript | R1 |
| `runtime/row-list.js` | 45 | what cannot be a word, a function or an object, by the number of its row | game, translator | each exit or publication | Rust | tables of words in the run's memory, walked in JavaScript | R1 |
| `runtime/entry-table.js` | 42 | What belongs to each live entry, by its index (`entries.js`) | game | each exit or publication | Rust | tables of words in the run's memory, walked in JavaScript | R1 |
| `region-limits.js` | 26 | how much one region takes in, whoever forms it | game, translator | a batch | Rust | arithmetic the Rust has already | R1 |
| `identity.js` | 25 | a number for an object, to ask later whether another is the same one without keeping it alive | game, translator | a batch | Rust | arithmetic the Rust has already | R1 |
| `whole.js` | 17 | a number as the small integer it is | game, translator | a batch | Rust | arithmetic the Rust has already | R1 |
| `runtime/code-writes.js` | 753 | Writes into code, and where code may be formed | game | each store into code | Rust | page flags, marks and what a store drops | R2 |
| `runtime/shared-code.js` | 521 | What the executors of one process know together about translated code, in shared memory | game | each store into code | Rust | page flags, marks and what a store drops | R2 |
| `runtime/pages.js` | 464 | The page-flag table | game, translator | each store into code | Rust | page flags, marks and what a store drops | R2 |
| `runtime/publish.js` | 1,653 | Publication | game | a batch | Rust | a region judged and entered; its record a row of words | R3 |
| `runtime/standing-region.js` | 242 | what stands for a region whose summary is known (`summary.js`), stored or formed on a translator | game | a batch | Rust | a region judged and entered; its record a row of words | R3 |
| `runtime/gone-regions.js` | 84 | The regions let go to the store and those that came back | game | a batch | Rust | a region judged and entered; its record a row of words | R3 |
| `runtime/used-again.js` | 77 | objects of one shape a region needs on its way to publication and never after | game | a batch | Rust | a region judged and entered; its record a row of words | R3 |
| `runtime/translators.js` | 1,007 | A runtime owns or borrows translators | game | a batch | glue | threads, messages and `WebAssembly.compile`; which batch goes where is decided in Rust | R4 |
| `runtime/forming.js` | 994 | Forming | game | a batch | Rust | what is formed and when | R4 |
| `runtime/runtime.js` | 882 | The runtime | game | each run | glue | enters regions and waits; the steps around it are a call each | R4 |
| `runtime/modules.js` | 841 | A region holds its module from publication until removal or replacement | game | a batch | glue | instances and modules are JavaScript's objects; the walk over a refused one's bytes goes to Rust | R4 |
| `runtime/variants.js` | 810 | The variants a region is formed in, each from its fast end | game | each turn | Rust | what a region is formed as, and when it ran | R4 |
| `runtime/state.js` | 518 | The runtime's state | game | each turn | Rust | what a region is formed as, and when it ran | R4 |
| `runtime/first-asked.js` | 454 | regions the engine's thread has a translator form (`first-batch.js`) | game | a batch | Rust | what is formed and when | R4 |
| `runtime/call-samples.js` | 274 | where a program's indirect calls went, as sampled | game | each turn | Rust | what a region is formed as, and when it ran | R4 |
| `runtime/ahead-compiler.js` | 205 | the functions a first call of would be felt, compiled on a worker first | game | a batch | glue | threads, messages and `WebAssembly.compile`; which batch goes where is decided in Rust | R4 |
| `runtime/compiled-ahead.js` | 203 | Functions of a compiled module made machine code ahead, on the thread that asks | game, translator, ahead | a batch | glue | threads, messages and `WebAssembly.compile`; which batch goes where is decided in Rust | R4 |
| `runtime/entered.js` | 170 | When the held regions were last entered | game | each turn | Rust | what a region is formed as, and when it ran | R4 |
| `wasm/calls.js` | 161 | The relocation gate walks finished wasm independently of the encoder | game, translator | a batch | glue | threads, messages and `WebAssembly.compile`; which batch goes where is decided in Rust | R4 |
| `runtime/module-bytes.js` | 138 | A batch module's bytes read section by section, no engine asked | game, translator | a batch | glue | instances and modules are JavaScript's objects; the walk over a refused one's bytes goes to Rust | R4 |
| `runtime/batch-starts.js` | 129 | which region of a batch has each block start its regions have entries at | game, translator | a batch | Rust | what is formed and when | R4 |
| `runtime/refused-module.js` | 120 | of a batch's module the wasm engine refuses, the regions it is refused for, and the others in a | game | a batch | glue | instances and modules are JavaScript's objects; the walk over a refused one's bytes goes to Rust | R4 |
| `runtime/table-room.js` | 117 | what a thread that translates itself does where its run has no page left for the tables a | game | a batch | Rust | what is formed and when | R4 |
| `runtime/claims.js` | 106 | the entries of the regions translators have formed and nothing has published yet, by key (`keyOf`) | game, translator | a batch | Rust | what is formed and when | R4 |
| `runtime/translator.js` | 74 | The connection to the translation worker | game | a batch | glue | threads, messages and `WebAssembly.compile`; which batch goes where is decided in Rust | R4 |
| `runtime/last-words.js` | 67 | A worker's uncaught error told with its stack | translator, ahead | a batch | glue | threads, messages and `WebAssembly.compile`; which batch goes where is decided in Rust | R4 |
| `runtime/translator-here.js` | 60 | a translator on the thread that runs the program (`worker | game | a batch | glue | threads, messages and `WebAssembly.compile`; which batch goes where is decided in Rust | R4 |
| `runtime/form-options.js` | 54 | How a runtime forms its regions, and that in the store's keys | game | a batch | Rust | what is formed and when | R4 |
| `runtime/ahead.worker.js` | 53 | compiles functions of modules ahead of their first call (`compileFunctions`) and does nothing else | ahead | a batch | glue | threads, messages and `WebAssembly.compile`; which batch goes where is decided in Rust | R4 |
| `runtime/collected.js` | 33 | told of what the engine collected, by one registry for the thread's life | game | a batch | glue | instances and modules are JavaScript's objects; the walk over a refused one's bytes goes to Rust | R4 |
| `runtime/answer-bell.js` | 28 | how a worker wakes the engine's thread after it posted an answer | translator, ahead | a batch | glue | threads, messages and `WebAssembly.compile`; which batch goes where is decided in Rust | R4 |
| `runtime/translator-rust.worker.js` | 15 | a translator by the Rust alone (`emitRust: 'alone'`) | translator | a batch | glue | threads, messages and `WebAssembly.compile`; which batch goes where is decided in Rust | R4 |
| `runtime/batch-record.js` | 845 | a batch asked of a translator, and its answer, as numbers in the workspace both threads hold | game, translator | a batch | Rust | one side writes words, the other reads them: both sides are Rust then, and no format in between is JavaScript's | R5 |
| `runtime/first-batch.js` | 618 | regions formed for the first time on a translator, their callees with them (`first-form.js`), and | game, translator | a batch | Rust | one side writes words, the other reads them: both sides are Rust then, and no format in between is JavaScript's | R5 |
| `emit-rust-former.js` | 512 | the forming in Rust asked for a region | translator | a batch | Rust | hands the emitter a region at a time; it takes a whole batch | R5 |
| `runtime/emit-jobs.js` | 496 | Emitting and encoding one region, with no memory of the machine | game, translator | a batch | Rust | one side writes words, the other reads them: both sides are Rust then, and no format in between is JavaScript's | R5 |
| `crt-dictionary.js` | 472 | The dictionary of C runtime functions a program links into its own image | game, translator | a batch | Rust | hands the emitter a region at a time; it takes a whole batch | R5 |
| `runtime/translating.js` | 455 | A worker forms jobs from the pages the executor read | translator | a batch | Rust | one side writes words, the other reads them: both sides are Rust then, and no format in between is JavaScript's | R5 |
| `emit-rust-regions.js` | 429 | The trial emitter in Rust as a batch's module takes its functions | translator | a batch | Rust | hands the emitter a region at a time; it takes a whole batch | R5 |
| `runtime/first-rows.js` | 381 | a batch of addresses to form regions at first (`first-batch.js`), and what came of each, as rows of | game, translator | a batch | Rust | one side writes words, the other reads them: both sides are Rust then, and no format in between is JavaScript's | R5 |
| `runtime/batch-rooms.js` | 356 | where a batch's bytes are made | game | a batch | Rust | one side writes words, the other reads them: both sides are Rust then, and no format in between is JavaScript's | R5 |
| `emit-rust-module.js` | 283 | A batch's module made by the Rust (`emit-rust/batch.rs`) | translator | a batch | Rust | hands the emitter a region at a time; it takes a whole batch | R5 |
| `runtime/batch-pieces.js` | 257 | a batch's bytes on the worker that makes them | game, translator | a batch | Rust | one side writes words, the other reads them: both sides are Rust then, and no format in between is JavaScript's | R5 |
| `runtime/batch-rows.js` | 243 | what a batch's translation gave, a row a job, in one run of words, read by the row's number from | game, translator | a batch | Rust | one side writes words, the other reads them: both sides are Rust then, and no format in between is JavaScript's | R5 |
| `emit-rust.js` | 174 | The trial emitter in Rust (`emit-rust/`) | translator | a batch | Rust | hands the emitter a region at a time; it takes a whole batch | R5 |
| `emit/module-options.js` | 153 | what a batch's options and its layout come to for the regions of its module, whichever builds it | game, translator | a batch | Rust | what a module is emitted under | R5 |
| `emit/width.js` | 135 | The register width a region is emitted for | game, translator, ahead | a batch | Rust | what a module is emitted under | R5 |
| `runtime/spare-pages.js` | 133 | pages of the run's memory for what the translator keeps or makes | game, translator | a batch | Rust | pages of the run | R5 |
| `fingerprint.js` | 125 | a function told by its bytes, whole or but for those that differ from copy to copy | game, translator | a batch | Rust | hands the emitter a region at a time; it takes a whole batch | R5 |
| `runtime/held-reader.js` | 124 | which code the running regions hold, read by a translator in the tables its engine's thread keeps | game, translator | a batch | Rust | one side writes words, the other reads them: both sides are Rust then, and no format in between is JavaScript's | R5 |
| `helper-list.js` | 103 | The runtime functions a call is formed as (`helpers.js`), as what each is told by and made as | game, translator | a batch | Rust | hands the emitter a region at a time; it takes a whole batch | R5 |
| `emit-rust-helpers.js` | 79 | The runtime functions a call is formed as (`helpers.js`), as the Rust is told of them once | translator | a batch | Rust | hands the emitter a region at a time; it takes a whole batch | R5 |
| `runtime/translating-rust.js` | 78 | how a translator by the Rust alone emits (`translating.js`) | translator | a batch | Rust | one side writes words, the other reads them: both sides are Rust then, and no format in between is JavaScript's | R5 |
| `runtime/emitters.js` | 67 | What the trial emitter in Rust and the JavaScript one each emitted (`emitRust`), as the workers | game, translator | a batch | Rust | one side writes words, the other reads them: both sides are Rust then, and no format in between is JavaScript's | R5 |
| `runtime/held-under.js` | 66 | what is made of a batch's layout, features and options, held for the batches after it | game, translator | a batch | Rust | one side writes words, the other reads them: both sides are Rust then, and no format in between is JavaScript's | R5 |
| `runtime/lent-ranges.js` | 60 | a range of the run's memory more for a batch under way | game, translator | a batch | Rust | one side writes words, the other reads them: both sides are Rust then, and no format in between is JavaScript's | R5 |
| `runtime/kept-view.js` | 41 | a view of a memory a batch reads through, the next batch's too where it asks for the same | game, translator | a batch | Rust | one side writes words, the other reads them: both sides are Rust then, and no format in between is JavaScript's | R5 |
| `emit-rust-opcodes.js` | 34 | The opcodes the Rust tells of, by their numbers (`Ins::opcode` of `decode.rs`), in the text the | translator | a batch | Rust | hands the emitter a region at a time; it takes a whole batch | R5 |
| `runtime/buffer-now.js` | 26 | a memory's buffer as long as the memory is, for who gives it away or does not know how far it will | game, translator | a batch | Rust | one side writes words, the other reads them: both sides are Rust then, and no format in between is JavaScript's | R5 |
| `runtime/relink.js` | 1,692 | Forming again what runs | game | a batch | Rust | what is moved to a larger module, or formed again | R6 |
| `region-told.js` | 76 | what a region was formed with beside its bytes, to form it once more alike | game | a batch | Rust | what is moved to a larger module, or formed again | R6 |
| `runtime/relink-job.js` | 26 | a region as a translator is told it, to form it once more and emit it | game | a batch | Rust | what is moved to a larger module, or formed again | R6 |
| `runtime/diagnostics.js` | 1,224 | The runtime's diagnostics | game | under observation | glue | reads the tables when asked and tells them | R7 |
| `runtime/made-log.js` | 306 | What a run goes on making, for a run under observation (`madeLog`) | game | under observation | glue | reads the tables when asked and tells them | R7 |
| `runtime/block-profile.js` | 297 | The block profile's readers (`blockProfile`) | game | under observation | glue | reads the tables when asked and tells them | R7 |
| `runtime/write-trace.js` | 292 | what stores a debug trace of writes sees | game | under observation | glue | reads the tables when asked and tells them | R7 |
| `runtime/transfer-checks.js` | 266 | the check of a transfer between regions | game | under observation | glue | reads the tables when asked and tells them | R7 |
| `runtime/profile-forms.js` | 126 | What a profiling run's hot code is made of, by instruction form | game | under observation | glue | reads the tables when asked and tells them | R7 |
| `runtime/hot-waits.js` | 106 | How long hot code waited for its translation (`timings`) | game | under observation | glue | reads the tables when asked and tells them | R7 |
| `runtime/code-granules.js` | 105 | where in its page a store into code fell, and where that page's code was | game | under observation | glue | reads the tables when asked and tells them | R7 |
| `runtime/held-rows.js` | 99 | The live regions told whole (`regionRows`, a run under observation) | game | under observation | glue | reads the tables when asked and tells them | R7 |
| `runtime/untranslated-stretches.js` | 85 | The longest stretches a program ran with its code not translated, when, and what the translator had | game | under observation | glue | reads the tables when asked and tells them | R7 |
| `runtime/settings.js` | 644 | The runtime's settings, one table | game | at start | glue | configuration, and what the engine can do | - |
| `runtime/setting-shapes.js` | 196 | What the translator's settings may be, by name (`EngineConfig`), and the check of them | game | at start | glue | configuration, and what the engine can do | - |
| `wasm/features.js` | 125 | What this engine's WebAssembly accepts, found out by offering it the smallest module that needs | game | at start | glue | configuration, and what the engine can do | - |
| `runtime/stack-probe.js` | 119 | How deep translated code's wasm calls may nest on this thread's native stack (`callDepth`) | game | at start | glue | configuration, and what the engine can do | - |
| `emit/math-imports.js` | 83 | the host's functions a module imports for the transcendentals | game, translator, ahead | at start | glue | `Math`'s functions for the modules | - |
| `emit-rust-file.js` | 77 | the module of the emitter in Rust: where its file is, and who compiles it | game, translator | at start | glue | where the module lies | - |
| `engine.js` | 58 | what every engine the core's cpu layer loads has, whatever emits on its thread | game | at start | glue | configuration, and what the engine can do | - |
| `host-math.js` | 37 | The host's math library where a browser's answers are not the processor's | game, translator, ahead | at start | glue | `Math`'s functions for the modules | - |
| `emit-rust.built.js` | 24 | the digests of the built emitter | translator | at start | glue | where the module lies | - |
| `wasm/need-simd.js` | 18 | refuses an engine without SIMD | game, translator | at start | glue | configuration, and what the engine can do | - |
| `index-rust.js` | 16 | the engine of a run that emits by the Rust alone (`emitRust | game | at start | glue | configuration, and what the engine can do | - |
| `version.js` | 13 | This package's version, as its package.json gives it | game | at start | glue | configuration, and what the engine can do | - |
| `wasm/types.js` | 12 | wasm's value types by their byte, for those that write no wasm themselves | game, translator, ahead | at start | glue | configuration, and what the engine can do | - |
| `interp-wasm.c` | 7,155 | the interpreter, in C | game | each run | Rust, then tests | the reference of its gate | I6 |
