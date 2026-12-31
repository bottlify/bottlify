# The emitter in Rust

A trial ([roadmap/rust-emitter.md](../../../../roadmap/rust-emitter.md)): the 32-bit emitter as one
wasm module beside the JavaScript one, which stays the reference. It gives the same bytes or says
why a region is not its own; nothing in between.

JavaScript forms a region and opens the module; `emit-rust-regions.js` offers the region to the
Rust (`emit_formed` of `lib.rs`), which answers function bodies for the same module, or a reason
and the JavaScript emits it.

| File | What it is |
| --- | --- |
| `arena.rs` | the room every table is taken from: `T` and `Vek` are copied handles, not owners |
| `body.rs` | a function's bytes, with the peepholes of `Body` in `wasm/encoder.js` |
| `numbering.rs` | a whole function's locals numbered again by how often the code names them (`wasm/numbering.js`) |
| `config.rs` | what a module is emitted under: the options and the addresses, as words |
| `width.rs` | what depends on the guest's width: registers, their locals, where the state's fields lie |
| `decode.rs`, `tables.rs` | the decoder; its tables, and the state's fields, are generated from the JavaScript's |
| `shape.rs` | what a region is: its blocks, ways out and tables |
| `../emit-rust-former.js` | asks the forming for a translator's batches, first and again |
| `helpers.rs`, `../emit-rust-helpers.js` | the runtime functions a call is made as, told once by their prints |
| `live.rs` | the code read where it runs, through the frame table, each byte once; the pages code is formed on |
| `stops.rs` | where a region stops at code that others hold, read from the tables of entries |
| `summary.rs` | what publishing asks of a region, as the store keeps it |
| `form.rs`, `told.rs` | a region formed here; one as words, told by JavaScript or to it |
| `sites.rs`, `edges.rs` | copies of callees for the loops that call them, edges and loops |
| `plan.rs`, `memory.rs` | which accesses are tested together, and an access |
| `region.rs` | the function around the instructions: entries, exits, state, calls |
| `batch.rs`, `transfer.rs` | a batch's module around its regions' functions, and the functions it has of its own |
| `integer.rs`, `rest.rs`, `rare.rs`, `flags.rs` | the integer instructions, those written less often, and those hardly ever |
| `x87.rs`, `x87_plan.rs`, `x87_stack.rs` | the x87: its instructions, what is known of the stack over the region, one instruction's effect on it |
| `x87_precise.rs` | what a module with nothing relaxed adds: the exceptions, the NaN chosen of two, a NaN hunt's record |
| `mmx.rs` | MMX: its registers, the stack's state after it, the forms that are not SSE's in a half |
| `strings.rs` | the string instructions, those done at once and a loop that copies by them |
| `compares.rs` | SSE4.2's string compares |
| `simd.rs`, `packed.rs` | SSE: the vectors and the low lanes held apart, the floats and the conversions; the packed integers and the shuffles |
| `locked.rs` | those no other executor may come between, as the host's atomics |
| `locked_long.rs` | the same of long mode, every value a quadword, and `cmpxchg16b` |
| `crt.rs` | a call to a runtime routine the dictionary knows, as the operation it is |

## Adding a layer

A layer is the instructions of one JavaScript file (`x87.js`, `simd.js`, ...).

1. Its operations are a list of its own in `LAYERS` of `scripts/build-emit-rust.mjs`. `tables.rs`
   then has the range their numbers lie in, by the layer's name in capitals.
2. Its code is a file of its own, `impl Emitter<'_>`, called from one arm of `emit_instruction`
   (`integer.rs`) for its range, with the instruction and whether its flags are read, as `rest.rs` is.
3. An instruction it has no code for the region leaves before (`refuse`), for the interpreter, as
   the JavaScript's does; `LEFT` of the build script lists those neither has code for. A shape it
   cannot do yet leaves the region to the JavaScript (`nope`), and the reason is counted.
4. A state of its own over the region is one field of `Emitter`; where `region.js` asks it
   something (an entry, an edge, an exit, a call that came back), `region.rs` calls it at the same
   place.
5. A table is taken from the arena, never from a `static`; there is no allocator and no crate.

`node modules/cork/scripts/build-emit-rust.mjs` builds it into `emit-rust.wasm`, and the same
sources into `emit-rust64.wasm` for a run whose memory is a memory64: no other run loads that one.
The second needs the compiler's library as sources (`rustup component add rust-src`), which has no
build of its own for wasm64. A package ships each file under a name with its digest; who opens the
workers compiles the run's once and gives each the module (`emit-rust-file.js`). The bytes are
committed: after a merge, `node tools/checks/after-merge.mjs` builds them again.

JavaScript and the Rust tell each other a place in memory by the number of its 32-bit word (`told`
of `arena.rs`, `wordAt` of `emit-rust.js`): one form for both builds, a u32 up to 16 GiB.

## The gates

- `emit-rust.itest.js`: whole modules, the corpus and seeded integer programs.
- `emit-rust-wide.itest.js`: the memory64's build past 4 GiB of one, its modules and rows the other's.
- `emit-rust-forming.itest.js`: forming alone, the corpus and seeded programs, whatever the
  operations: blocks, ways out, tables, hash, pages and the bytes read.
- `emit-rust-long.itest.js`: long mode's instructions one at a time, over the decoder's tables.
- `emit-rust-regions.itest.js`: batches as a translator emits them, under each option set, and
  every form of the decoder's tables under each prefix, whose refusals must be `LEFT`'s;
  `emit-rust-relinks.itest.js`: regions formed there again, with calls predicted and hosted.
- `tools/checks/two-emitters.mjs --other modules/cork/src/testing/emit-rust.other.js`: every
  option, layout and host in turn (`--bits 32` until the Rust has 64), and why it left the rest.
- `tools/checks/emit-digest.mjs --rust --check`: the kept digest with the Rust asked first, and
  what it left, by the reason. That count is the order of the work.
