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

## Sites

Task 1, 2026-11-30. Every site in `modules/core/src` and `modules/cork/src` (tests, fixtures, tools
left out) that makes shared or large memory, found by `tools/checks/check-machine-buffer.mjs` (the
counts below are its `--list`; `tools/checks/machine-buffer-baseline.json` holds the same, with a
reason each, and only shrinks). Sizes are from the code, not measured. The thread is the one that
runs the creating code as read from it (not traced in a run): *page* the main thread, *engine* the
worker that runs the machine and its layers, *process* a process's worker, *any* a function the
caller's thread runs. "Task" is the plan task above that moves the site. SAB is
`new SharedArrayBuffer`.

### Allowed for good, outside the baseline

| Site | Owner | Size | Thread |
| --- | --- | --- | --- |
| `layers/cpu/internal/cork-host.js:594` `ownedMemory` | cpu: the machine memory | `initial` pages, `maximum` pages, shared (task 4 makes the maximum the bottle plus the shell region) | engine |
| `system/buffers.js:160` `new WebAssembly.Memory` | system: the primitive `ownedMemory` calls | what its caller asks | any |
| `cork/src/machine.js:84` `new WebAssembly.Memory` | cork's own memory (tables and a test machine's RAM) | layout's pages | the thread that builds the machine |
| `cork/src/wasm/features.js:87,130,226` `new WebAssembly.Memory` | cork: feature probes | 1 page, or the probed size and dropped | any |

### Baselined

| Site | Owner (layer, purpose) | Size | Thread | Task |
| --- | --- | --- | --- | --- |
| `app.js:368` SAB | page: the engine's nap word | 4 bytes | page | 6 |
| `app.js:3731` SAB | page: the volume's 26 revision words | 104 bytes | page | 6 |
| `host/frame-clock.js:41` `createJournalMemory` | host: frame-time journal | 1024 x 16 bytes | page | 6 |
| `host/pool/pool.js:156` SAB | host: a pool worker's busy cell | 16 bytes | page | 6 |
| `host/process.worker.js:220` SAB | host: the process's posted-batch word | 4 bytes | process | 6 |
| `host/remote.js:138` SAB | host: the signal word | 8 bytes | page | 6 |
| `host/remote.js:145` `createRingMemory` | host: the inbound input ring over the signal word | `INBOUND_BYTES` | page | 6 |
| `host/serve.js:684` SAB | host: the serving engine's posted-batch word | 4 bytes | engine | 6 |
| `layers/cache/account.js:40` `createAccountMemory` | cache: the run account (limit, kinds) | a few words | engine | 4 |
| `layers/cpu/internal/cork-host.js:268` SAB | cpu: the shared time-stamp counter (`createTsc`) | `TSC_WORDS` words | engine | 6 |
| `layers/cpu/internal/executor.js:90` SAB | cpu: an executor's bell | `BELL_BYTES` | engine | 6 |
| `layers/cpu/internal/executor.js:193` `createLinkMemory` | cpu: the executor link | `LINK_BYTES` | engine | 6 |
| `layers/cpu/internal/executor.js:194` SAB | cpu: an executor's state words | `STATE_BYTES` | engine | 6 |
| `layers/cpu/internal/gc-nudge.js:101,188` `new ArrayBuffer(n)` | cpu: a throwaway allocation that makes the collector run, holds no data | `nudge.bytes`, `CODE_NUDGE.bytes` | engine | 8 (the owner decides whether it stays) |
| `layers/cpu/internal/unbroken.js:40` SAB | cpu: the unbroken-ranges table (default argument) | (1 + 4096 x 2) x 4 bytes | engine | 6 |
| `layers/filesystem/internal/shared-sharing.js:65` `ownedBuffer` | filesystem: the file-sharing table | (header + slots) x 4 bytes | any | 6 |
| `layers/graphics/opengl/glsl-link.js:829` `new ArrayBuffer(n)` | graphics: a linked program's uniform defaults | `storeWords` x 4, per link | engine / graphics worker | 7 |
| `layers/graphics/opengl/matrix.js:59` `new ArrayBuffer(n)` | graphics: the matrix pool's blocks | `MATRICES_PER_BLOCK` x 128 bytes each | engine / graphics worker | 7 |
| `layers/graphics/remote/connect.js:310` SAB | graphics: the worker's shown-frame word | 4 bytes | engine | 6 |
| `layers/graphics/remote/connect.js:590` `createRingMemory` (x2) | graphics: calls ring and replies ring | 2 MiB and 256 KiB | engine | 6 / 7 |
| `layers/graphics/remote/fence.js:42` SAB | graphics: the fence | 8 bytes | engine | 6 |
| `layers/graphics/remote/lending.js:66` SAB | graphics: the lending slots | 4096 x 8 + 4 bytes | engine | 7 |
| `layers/graphics/remote/lending.js:67` `ownedBuffer` | graphics: the lend stash | 16 MiB | engine | 7 |
| `layers/graphics/remote/ring.js:458` `new ArrayBuffer(n)` | graphics: the reader's copy of a multi-part record | the record's length | graphics worker | 7 |
| `layers/graphics/remote/wire.js:194` `new ArrayBuffer(n)` | graphics: the wire encoder's batch buffer, grown | from 64 KiB, doubled | engine | 7 |
| `layers/graphics/seam/structs.js:284,594` `new ArrayBuffer(n)` | graphics: the struct staging buffer, the outgoing dwords | grown to the largest asked | engine | 7 |
| `layers/graphics/webgpu/internal/buffers.js:167` `ownedBuffer` | graphics: a dynamic buffer's CPU shadow | the buffer's size | engine / graphics worker | 7 |
| `layers/graphics/webgpu/internal/fake-device.js:372,792,1025` `ownedBuffer` | graphics: the fake (test) device's texture and buffer bytes | texture or buffer size | tests' thread | 8 (not a run's memory; the owner decides) |
| `layers/kernel/internal/threads.js:367,371` `createTableMemory` | kernel: the scheduler's page table (1 GiB of pages by default) and counters | rows x columns words | engine | 6 |
| `layers/kernel/module.js:35` SAB | kernel: the module fence | 4 bytes | engine | 6 |
| `layers/log/internal/journal.js:155` `createJournalMemory` | log: a journal's memory (through `shared-journal.js`) | `bytes`, 1 MiB by default | any layer's thread | 6 |
| `layers/log/internal/metrics.js:64` `createTableMemory` | log: a layer's published metrics table | rows x columns | any layer's thread | 6 |
| `layers/log/internal/shared-journal.js:41` `createJournalMemory` | log: journal records | `bytes`, 1 MiB by default | any layer's thread | 6 |
| `layers/log/internal/shared-journal.js:120` `ownedBuffer` | log: journal dictionary | 512 KiB by default | any layer's thread | 6 |
| `layers/win32/user32/manager.js:99` SAB | user32: the window cells | `WINDOW_CELLS.length` x 4 | engine | 6 |
| `process/beside.js:224` `createLinkMemory` | process: the link to the run cache | `CACHE_CALLS`, 256 words x 8 slots | process | 6 |
| `process/run-cache.js:161` `openKeeper` | process: the run cache's keeper (segments of 16 MiB, records, names), under the 224 MiB cache account | 16 MiB per segment | engine | 5 |

43 baselined, 6 allowed.

### Not caught by the validator

- **Typed arrays of a dynamic length** (`new Uint8Array(n)`, about 1300 in core, nearly all views, a
  decoder's output or one call's staging): no syntax tells a store from a view. Long-lived stores of
  program data found by reading, to be placed by the tasks above or judged by the owner: the texel
  store's bodies (`layers/graphics/internal/texel-store.js`, task 5), a mounted bundle's file reads
  (`process/bundle-mount.js:793`, `bundle-in-place.js:118,267`, task 5), `storage.js:181`, the loader's
  image copy (`layers/loader/internal/image.js:155`), the sound buffers' diagnostic copy
  (`layers/audio/dsound/buffers.js:215`), and the graphics capture and replay (`remote/capture.js:297`,
  `remote/replay.js:3126`). `check-copies.mjs` counts the copies of guest bytes among them.
- **`new ArrayBuffer` inside `new DataView(...)`**: a struct or a scratch word built for one call
  (about 120 sites, nearly all 4 to 64 bytes). Two are sized by a count and could pass 1 MiB in one call
  (`d3dx9/sprite.js:139` vertices, `ntdll/functions.js:476`); they are transient.
- **Cellar's own internals** (`@bottlify/cellar`, not in these two trees): the keeper's segments and the
  primitives make their own buffers there; tasks 2-3 change them.
