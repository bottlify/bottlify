# An interpreter's step in Rust over kept records (a trial, laid aside 2026-12-26)

Status: a prototype outside the build, not linted, 32-bit code and integer instructions alone. It is
kept so that its numbers can be made again. `roadmap/rust-emitter-64.md`, section F, is the plan.

**What it is.** `step.rs` decodes an instruction once by the translator's `decode.rs` and keeps a record
of 32 bytes for it in a table with one place an address. A step finds the record, compares the
instruction's bytes with those it was made from, and runs it: nobody has to drop a record as code is
written. It tests pages, frames and code marks and counts hot starts as `interp-wasm.c` does. Not in
it: 64 bits, x87, SSE, repeated strings, instructions past 12 bytes, a watched page's store, a frame
away (it traps).

**How to run it.** Copy `step.rs` beside `src/emit-rust/interp.rs`, add `mod step;` there, and build
`interp.rs` as `narrow` in `scripts/build-emit-rust.mjs` does, with `-A warnings`. Then
`node loops.mjs <tree> <module.wasm>` and `BITS=14 node images.mjs <tree> <module.wasm> [repeats]
[names]`, `BITS` the table's places as a power of two. Both run the C and the Rust in one memory and
stop, or say DIFFERS, where registers, flags, memory or the count of instructions are not the same.
What the Rust has no code for the C runs, one instruction at a time.

**Measured** 2026-12-26 on d70efd97e's sources: node 24.24.0, a 4-core cloud VM, processor and power
plan not recorded; medians, ns an instruction, C -> Rust, a table of 2^14 places (512 KB).

| What | C | Rust |
| --- | --- | --- |
| a loop over memory (21 repeats, 3 runs) | 17.0-18.3 | 8.3 |
| a loop over registers | 15.1 | 7.1-7.2 |
| a loop over the stack | 13.0-13.3 | 8.3 |
| 12 integer programs of `bench/micro` (7 repeats) | 14.4-17.7 | 7.9-9.3 |
| calls4096-order, calls4096-scatter | 15.4-15.7 | 30-33 |

The end state was the C's in all 22 programs of `bench/micro`; 14 of them are integer enough to time.
The two of 4096 functions do not fit the table: 53 and 46 % of their steps decode anew. By the
table's places, order / scatter as a share of the C's time, one run (runs differ by up to a third):

| Places | Memory | Share | Misses, % |
| --- | --- | --- | --- |
| 2^15 | 1 MB | 1.46 / 1.46 | 38 / 33 |
| 2^16 | 2 MB | 0.93 / 1.17 | 14 / 13 |
| 2^17 | 4 MB | 0.64 / 1.10 | 0 / 0 |

Calculated: a miss costs some 45 ns, so the Rust is even with the C near 14 % of misses.
`decode.rs` alone takes 17-39 ns an instruction at 32 bits and 45-75 at 64.

**Tried and not kept**, all on calls4096: two ways a place (`two-ways.patch`) gains some 15 % at 2^15
and loses at 2^16; the bytes read as two words at once, and the decoded instruction taken by
reference, are inside the noise.

**Not known**: how many steps a game would decode anew. The setting `interpretedMisses` (the commit
before this one) counts it: go on where misses and first sights together are under 10 % and the
interpreter takes over 3 % of the thread's time in a load or a fight; else leave F, the decoder shared
with the unwinder staying.
