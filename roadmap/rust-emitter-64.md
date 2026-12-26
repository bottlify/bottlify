# 64 bits in the Rust emitter

Status: a plan, 2026-12-26. Done: piece 0; A, the decoder (`emit-rust-decode.itest.js`), forming with
its switches and a translator's batches of it (`emit-rust-forming.itest.js`); B, C and E, every form
of the decoder's tables between registers and on memory, strings, loops, locked and runtime routines
(`emit-rust-long.itest.js`); D (`emit-rust-long-branches.itest.js`, `emit-rust-module.itest.js`). Each
is the JavaScript's byte for byte, but for a memory64. With `emitRust` a 64-bit process has its
regions formed and emitted so: whole programs leave what the interpreter does
(`runtime64-rust.itest.js`, core's `rust-forming.itest.js` and `rust-translator.itest.js`). Numbers
marked (guess) were not measured.

The product's translator is to be wasm alone at both widths, with the JavaScript kept as the tests'
reference. What the Rust has no code for yet it refuses by the name of the piece it lacks
(`Why` in [`lib.rs`](../modules/cork/src/emit-rust/lib.rs), `long mode: ...`).

## What is shared, what is not

Of the 621,143 instructions the 64-bit gate emits (`two-emitters.mjs`, repeats across batches
counted), 47 % work on doublewords and no quadword, 18 % on a quadword register, 6 % are SSE; 29 %
touch memory and 20 % name r8 to r15.

| | Shared with 32 bits | New |
| --- | --- | --- |
| Decoding, forming | the tables, blocks, exits, stops, the hash | REX, 64-bit sizes and immediates, addresses from rip, the encodings long mode drops, switches of `region-switch64.js` |
| Integers | every doubleword, word and byte operation, wrapped on the way in and extended on the way out | quadword forms, `mul` and `div` in halves, an i64 flag record |
| SSE, MMX, x87 | nearly all | a quadword register as an operand, their addresses |
| Memory | the plan of accesses, windows, stores into code | an i64 address, the 4 GiB window's test, a space past it, 8-byte table entries |
| The function | blocks, edges, liveness, budgets | sixteen i64 registers, rcx, rdx, r8 and r9 carried, 8-byte pushes and returns |
| The module (`batch.rs`) | sections, names, arms | types and helpers of i64, a memory64's import |

One build serves both widths: a field of `Config` says which, as in the JavaScript. Compiled once for
each width it would be nearly twice its 916 KB (guess).

## The pieces

**0, first and alone: the width.** `width.rs` as `emit/width.js`; the configuration's words for the
space, the code's base and the entries' size; `Ins` with sixteen registers and 64-bit values;
`leftFor` lets the width through and each piece refuses by name what it has not (`Why`). The 32-bit
digest must not change. Then the others go side by side, each in its own files:

| | Piece | Files | Reference |
| --- | --- | --- | --- |
| A | Decoding and forming | `decode.rs`, `form.rs`, `sites.rs`, `told.rs`, a new `switch64.rs` | `decoder.js`, `region.js`, `region-switch64.js` |
| B | Integers and flags | `integer.rs`, `rest.rs`, `flags.rs`, `compares.rs` | `integer.js`, `flags.js` |
| C | Memory and strings | `memory.rs`, `plan.rs`, `stops.rs`, `strings.rs` | `memory.js` |
| D | The function and the module | `region.rs`, `edges.rs`, `live.rs`, `batch.rs`, `transfer.rs` | `region.js`, `module.js`, `calls.js` |
| E | SSE, MMX, x87, locked, the C runtime's routines | `simd.rs`, `packed.rs`, `x87*.rs`, `mmx.rs`, `locked.rs`, `crt.rs` | the files of the same names |

A is judged without the others, by the formed words. B, C and E need D's prologue and exits before a
region of theirs passes, so D's first part (registers, entry, exits, straight code) lands right after
0. Five can work after that; with three, A with E, B with C, and D.

Layouts in this order: the 4 GiB window, which is what a 64-bit process has by default; a space past
it, alone and in a run; then a memory64.

## How each piece is judged

- `two-emitters.mjs` at 64 bits, byte for byte the JavaScript's over its four layouts: a piece says
  how many regions the Rust took and why it left the rest, and none may differ.
- The forming gate at 64 bits (`emit-rust-forming.itest.js`), its words the JavaScript's.
- The processor's 64-bit corpus, seeded programs and `runtime64*.itest.js` with `emitRust: 'alone'`,
  where the JavaScript can hide nothing.
- The 32-bit digest unchanged, and garbage and time measured at both widths.

## Size

At 32 bits the Rust is 24,000 lines past its tables, and took several sessions about four hours from the
first commit to every region of the corpus (2026-12-25, 18:40 to 22:43). The JavaScript names the
width or an i64 operation in some 850 lines. The Rust to add is 5,000 to 7,000 lines (guess).

## F. The interpreter

The interpreter goes to Rust too and shares its reading of an instruction with the translator (the
owner's decision, 2026-12-26). It begins once A has the decoder at both widths. `interp-wasm.c` stays
the product's until the Rust passes what it passes, and is then a reference beside the JavaScript.

**Shared.** `decode.rs` and `Ins`: prefixes, operands, their sizes and addresses, which forms are
refused. The tables of what an instruction reads, writes and may fault on; the state's places
(`tables.rs`, from `layout.js`); the flags' bits and the record's kinds. Of the C's 5,987 lines 552
name an opcode, a prefix or a ModRM byte, 271 of them its cases: some 700 lines go (guess).

**Not shared.** What an instruction does. The emitter writes wasm that does it, the interpreter does
it: a flag folded, an 80-bit number read, a page's flags tested are code in one and code that writes
code in the other. One text for both would be a generator of its own; not planned. What the two must
agree on is held by the gates.

**First, a measurement, before any of it is written.** The C decodes as it executes and keeps
nothing. A whole `Ins` a step costs more, and nobody has measured how much: the first step decodes
the benchmark's instructions by `decode.rs` and says the time of one beside the C's time to run it.
If it is not small, decoded instructions are kept by address, and a write to code has to drop them,
which the C never needed.

**Two modules of one crate**: the threads that run a program need no translator, and the translator's
is 940 KB where an interpreter's is some 120. Five builds of the C become fewer if the width is a field,
as in the emitter; which costs less is measured with the first step.

**Judged by** the processor's corpus at both widths, the forms the wasm interpreter is held to now,
Wine's programs, a speed no lower than the C's on its own benchmark and in a game, and the size.
