# One machine buffer

Status: plan, no code. 2026-11-30. Owner's rule P0 (CLAUDE.md "The guest's memory is the
application's only memory"). Numbers marked *measured* come from Doom 3 in Chrome on 2026-11-30;
the rest are not measured.

## The model

A bottle is a machine for one program. Its memory is **one shared buffer** the size of the bottle -
the machine's RAM - and Cellar is that machine's memory system:

| Windows | Here |
| --- | --- |
| physical RAM | the machine buffer: one shared `WebAssembly.Memory` (its `SharedArrayBuffer`) |
| the memory manager | Cellar's account: every byte of the buffer is given by it, under one limit (the bottle) |
| the page file | Cellar's cold disk on OPFS |
| a driver's, the kernel's memory | regions of the same buffer the program does not see |

Everything the program needs and everything the shell keeps for it lies inside the buffer as a
region: the program's RAM, the run cache's bodies (bundle blocks, translation records, texels,
sound, glyphs, scratch), command rings, links, journals, tables, a graphics driver's data. Threads
(engine, process, executors, graphics worker, sound worklet) read and write it in place and pass
positions and signals, never bytes. Outside the buffer only what cannot be in it: the translator's
wasm modules and cork's own memory, and the GPU's objects.

## Why

*Measured*: Doom 3 with a 512 MB bottle held 1.7-2.0 GB hot (private working set) in its menu;
the translator off, 979 MB. An iPhone's Safari refused the machine's memory at start
(`RangeError: Out of memory - guest memory: initial 256 MiB, maximum 2048 MiB, shared`): the shell
makes its own shared buffers - Cellar's keeper segments (16 MiB each), every ring, link, journal and
table, the account's words, the keeper's records - 15 sites in core and cork and the primitives
inside Cellar, each a separate reservation.

## The layout

```
0 ............................ ramTop ......................... machineTop
| the program's RAM (grows as  |  shell region: the program never |
| it is given, VirtualAlloc's  |  gets an address here (as the     |
| arena)                       |  engine area today, `engineArea`) |
```

- The buffer's maximum is the bottle's size plus the shell region - not a 2 GiB guest ceiling. The
  program's address space above `ramTop` stays closed, as a machine with less RAM.
- The shell region is one Cellar **arena**: an allocator of regions `{ offset, length }` over the
  machine buffer, charged to the account by kind (cache, ring, journal, table, driver, engine).
- A growing shared memory keeps every view valid when it grows; a region is named by its offset,
  and a thread maps `new Uint8Array(machine.buffer, offset, length)` itself.

## Cellar API (the only change in Cellar)

1. `createArena({ buffer, from, to, account })` - regions of a given shared buffer; `arena.take(kind,
   bytes, align)` answers `{ buffer, offset, length }` or null (refused like an account take), and
   `arena.give(region)` returns it. Lives in shared memory itself (its free list in the arena's
   first words), so every thread allocates without a call.
2. Every primitive that makes memory takes a region instead: `openKeeper({ arena })` places its
   segments, records, names and letGo there; `createRingMemory`, `createLinkMemory`,
   `createJournalMemory`, `createTableMemory`, the account's words and a doorbell take
   `{ region }`. Without an arena they make their own buffer as today (Cellar stays a library others
   use); with one they make none.
3. A test per primitive that with an arena no `SharedArrayBuffer` is made (count them), and the
   existing suites over an arena.

## Tasks

| # | Where | Task |
| --- | --- | --- |
| 1 | core | Inventory and validator: every site that makes a SharedArrayBuffer, a WebAssembly.Memory or an ArrayBuffer over 1 MiB holding program data, with its owner; `tools/checks/check-machine-buffer.mjs` fails on a new one outside the allowed list (machine memory, cork's memory, test files); baseline only shrinks |
| 2 | Cellar | `createArena` over a given buffer, in shared memory, charged to the account; tests |
| 3 | Cellar | keeper, ring, link, journal, table, doorbell, account words take a region from an arena; tests count buffers made |
| 4 | core | the machine buffer: maximum = bottle + shell region; the shell region an arena handed to the run's account; the launcher passes the bottle as `memorySize` and `machineMemory` |
| 5 | core | the run cache's keeper on the arena (texels, records, blocks, sound, scratch) |
| 6 | core | rings and links (graphics, process, input, sound), journals, tables on the arena |
| 7 | core | GLDRIVER's held pages and GLTRANSPORT's command ring in the shell region |
| 8 | check | the validator's baseline at zero outside the machine and cork; Doom 3 hot memory in menu and play; an iPhone starts it |

Order: 1, then 2-3 (Cellar), then 4-7 (core), 8 at each step.
