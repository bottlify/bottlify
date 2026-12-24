# One machine: RAM and a page file, as Windows has

Status: plan, partly done. 2026-12-01 (MMU), 2026-11-30, rewritten after the owner's review the same day (the first
version carved a separate "shell region" out of the buffer - wrong: Windows has no such region).
Numbers marked *measured* are Doom 3 in Chrome, bottle 512 MB, hot = private working set; the rest
are not measured.

## The model (agreed with the owner)

- A `.btl` is a Windows program; Bottlify is the Windows it runs in: core emulates Windows, cork
  translates its x86 to wasm while it runs.
- The bottle's size (512 MB, 1024 MB) is the machine's **RAM**. Everything the program creates and
  touches, and everything our Windows does for it - kernel objects, a driver's data, the file cache,
  command rings to the GPU, journals - lies in that RAM, as on Windows, where the kernel and drivers
  take pages from the same physical pool as the program.
- One memory manager owns the RAM: it gives pages to the program (`VirtualAlloc`, heaps, mapped
  files) and to our Windows alike, from one pool, under one limit. When RAM is full a cold page goes
  to the **page file** and its place is reused. No cache, copy or buffer beyond the RAM exists - a
  Windows cannot allocate memory its machine does not have.
- Outside the RAM only the machine's external devices: the processor (cork's translation, its wasm
  modules and its own memory), the GPU (WebGPU) and the sound card (Web Audio). The translator's own
  weight is a separate matter.
- Cellar is the memory system: its keeper's hot/cold machinery is the page file (cold bodies on OPFS),
  its account the memory manager's ledger, its rings, links, bells the way threads hand each other a
  place in RAM instead of bytes.

## The browser's one hard rule

A wasm memory never gives a touched page back to the OS (no decommit, no `memory.discard` shipped).
So the RAM is one shared `WebAssembly.Memory` whose `maximum` is the bottle and which never grows past
it; the manager **reuses** pages rather than freeing them. Hot memory then peaks at the bottle, never
above it - the page file is what absorbs a program that wants more (slower, but it does not crash).
This is also why "RAM = the keeper's own segments" is worse: each segment is a separate reservation
(the iPhone fails on them) and program data would be copied between its memory and the segments.

## What was broken, and stands today (2026-12-24)

The list is of 2026-11-30; each line says what became of it and how that is known. Measured on dev
393b1c5d4 in node, on programs of a few calls; no game and no phone was measured again.

1. **No limit** - *mended*. The run's memory has the bottle for its `maximum` (`runMemoryOf` in
   `app.js`): grown until it refuses, it holds 64, 256, 512, 1024, 2048 and 4096 MiB for bottles of
   those, and begins at 1 to 2 MiB; 8 GiB was not measured. The machine's account is limited to the
   smaller of `memorySize` and `machineMemory`, so a launcher that passes `memorySize` alone, as
   ours does, has its limit (512 MiB alone, and with 1024 for the other either way: 512).
2. **The cache was a second memory** - *mended*. Its segments are the machine's pages, under its
   account's `cache` kind and no budget of its own; the bottle bounds it with the guest.
3. **~40 separate shared buffers** - *mended*. `check-machine-buffer` knows three places outside:
   a staging buffer for a queue that refuses a growable view (A299), the tests' stand-in device, and
   a throwaway that wakes the collector. Whether the iPhone's Safari, which refused the memory of
   2048 MiB at start, takes the bottle's: not measured.
4. **Our Windows keeps its state in JS heaps** - *partly*. Handles, threads, processes and the names
   of kernel objects are tables in the run's memory now (`openTable`, by reading); the registry is
   still a tree of JS objects. How much is left nobody knows: most pools of the report's
   `notAccounted` say "not measured", and the 979 MB of then was not measured again.
5. **Instruments that lie or are missing** - *partly*. The machine's account says who holds its
   pages, by kind. The translator's modules are still weighed by a factor, not measured.

## What is missing

1. A **page manager** over the RAM: a page table in shared memory (owner, state hot/cold/locked,
   last use), one free/clock list, eviction of cold pages to the page file and page-in on access.
   For the program's pages the access trap exists already: cork's page flags (`INACCESSIBLE` + a
   fault the interpreter turns into a page fault - GLDRIVER's held pages use it).
2. **Kernel allocations from the RAM**: a pool (like Windows' paged/non-paged pool) the layers take
   their structures from - rings, journals, tables, the window cells, a driver's data - in pages the
   program's address space does not map (its kernel half, above the program's addresses).
3. **The page file**: the keeper's cold disk on OPFS, sized `min(2 x RAM, 8 GB)`, holding
   evicted pages by page number. Clean pages of a file (an image, a bundle's data) are not written to
   it - they are read again from their file, as Windows drops clean image pages.
4. The launcher passing the bottle as the RAM (`memorySize` and `machineMemory`) and the page file's
   size.

## The MMU (owner's decision, 2026-12-01)

A guest address is today an offset in the guest memory, so the memory must reach the highest address
a program uses, and programs place them widely (DLLs at fixed bases, `MEM_TOP_DOWN`, sparse reserves,
4 GB for a large-address-aware one). A browser reserves the whole maximum (an iPhone's Safari refused
2 GiB, then a 16 MiB segment beside 1 GiB), so the RAM cannot be the bottle without translating
addresses. The machine gets an MMU: a page table (64 KiB frames, one u32 each, 256 KiB for 4 GiB)
maps a virtual frame to a physical one in the RAM; the RAM is exactly the bottle, the address space is
Windows's, a page paged in lands in any free frame, and one physical frame may be mapped twice (a
section viewed twice, a file-cache body mapped into the program without a copy).

Cost, measured with cork's stand in the browser (Chrome 158, macOS, 12 cores, 32 GiB; 5 runs of 7
rounds; base 7aa21ddb6; probes on a throwaway branch, not in the tree):
- every access through the table (shift, mask, load, add; probe f812f6628): 1.2x the base's time
  typically, up to 1.6x (vcall-x87 1.64, str-x87 1.48, sort-x87 1.39-1.49, tree-x64 1.46-1.63);
- one add an access, the delta loaded once a region (the lower bound; probe 05d809431): 0.97-1.15x
  (str 1.08-1.12, vcall 1.07-1.15, crc 1.06-1.13, game 1.04-1.08, the rest within 1.06), owner:
  tolerable, accepted for every program.

The real cost lies between: a group of accesses off one register (a frame, a struct, an array; cork's
access groups, `emit/memory.js`) translates once at its check and adds a delta at each access; an
access no group takes (a pointer chased) looks the table up itself. Reads are untested today and take
no group, so the work in cork is: groups for reads, the delta at a group's check (a window whose two
frames are not adjacent physically takes the per-access path, as a flagged window does now), the
lookup on the rest, and the far table of 64-bit windows folded into the same table.

## What to do, in order

| # | Where | Task |
| --- | --- | --- |
| 1 | core | Done 2026-11-30 (0346423): inventory of every buffer site and `check-machine-buffer` (baseline only shrinks). |
| 2 | core + launcher | The RAM is the bottle: guest memory `maximum` = bottle (round to 64 KiB), never the guest ceiling; the run account's limit = bottle; the launcher passes both. The program's address space above the RAM stays reserved-not-backed (`VirtualAlloc` refuses commit past RAM + page file as Windows does). |
| 2b | cork | The MMU above: read groups, a delta per group, the lookup elsewhere, one table for 32 and 64 bits; gated against the identity table (seeded programs down both, as the access groups' gate), measured on the stand at 32 and 64 bits against the lower bound. Then the memory's `maximum` is the RAM. |
| 3 | Cellar | Done in Cellar `dev` (1.2, not released): the keeper inside one given memory (arena, index, segments, `{ memory, root }` to a thread), `evict` / `evictAll` / `restore` / `drop`. Open there: the account in the memory, the SAB-count test, docs, `segmentAlign`. |
| 4 | core (cpu, memory) | Program pages under the pager: a cold page closed with cork's page flags, a fault on it pages it in (synchronous, on the faulting thread, as GLDRIVER's held pages wait); VirtualAlloc/commit take pages from the pager; free returns them. |
| 5 | core (kernel) | The kernel pool: one allocator over pages of the RAM in the kernel half; move every baselined site of plan inventory task 6 (rings, links, journals, tables, bells, window cells, the scheduler's table, file-sharing table) onto it. The validator's baseline shrinks with each. |
| 6 | core (filesystem, cpu) | The file cache in RAM pages: bundle blocks and file reads as pages of the RAM (clean, dropped not paged out); the translation store's records as file data read on demand, not held. The run cache's own segments and its 224 MiB limit go. |
| 7 | core (graphics, audio) | Driver data in RAM: GLDRIVER's held pages are already the program's own; the graphics models' state (uniform defaults, matrix pools, CPU shadows, the 16 MiB lending stash), D3D's resources and the sound arena move to kernel-pool pages; the worker reads them in place; the GPU and the audio worklet are devices that read RAM. |
| 8 | core (win32) | Long-lived state of our Windows (window, handle and COM objects, the registry) in kernel-pool pages, read through the guest port; JS objects keep only references. Largest by measurement first. |
| 9 | check | Validator baseline at zero outside the RAM and cork; Doom 3 hot memory <= bottle + translator + devices, in menu and play; an iPhone starts it; a program asking more than the RAM keeps running on the page file. |

Calls between the guest and our Windows stay as they are: a guest-to-host call reads the program's
bytes in place through the guest port (K4); no copy is needed for that, only for what a device must
hold (the GPU's own textures).

## The machine in Cellar (plan, stage 1 done for one process; 2026-12-04)

The owner's direction (2026-12-04): Cellar is the module that keeps data hot and cold; what we
have moves into it. First the guest machine with its RAM; then the page file inside Cellar, which
handles hot and cold from within; in the end core's memory layer is Cellar. Answered the same day
(owner questions 13, 14): a process's tables take frames of the bottle's one memory like anything
else, no fixed number of slots, and a process with no room waits `machineWaitMs` and fails to
start as one with no commit does; a process holds the frames it was given, the machine's limit
the RAM's frames. Cellar's part goes to its `dev` branch (1.3), core takes it by its range.

Cellar 1.2 has the mechanisms already, and stages 1-2 are built on them, not on new ones
(coordinator, 2026-12-04): `openKeeper({ memory })` takes an arena or the host's own `{ memory,
take, give }` and puts the keeper's index, every body and its account in that memory;
`keeper.shared` hands each thread the memory and the index's root; `evict` writes pages to the
disk from where they lie and frees their memory, `restore` reads them back in place, `drop`
forgets a freed page and its copy; `segmentAlign` starts every segment on a frame the host names,
so a body maps into a program's pages through the frame table. Where Cellar does not fit what core
needs, Cellar itself changes (dev, 1.3, with its tests), never a wrapper or a private mechanism in
core around it (owner, 2026-12-04: «Менять cellar можно - хакать вокруг не надо»). The first such
change: one memory's page account, shared by every thread (`openPages`, and `pageArena` for a
keeper on those pages) - core's `frames.js` was a private one beside Cellar's arena, and goes.

The measure is the process walk of the renderer (committed and resident private bytes by
allocation). On mmu (Doom 3's demo in play, the stand at ~300 s, measured by the coordinator):
renderer 1 979 MB committed / ~1 450 resident; the guest memory 512 / 260; Cellar's own memory
278 / 230. One memory the bottle's size in place of the two is the target; how much of the
renderer's figure that is, past the second memory's 278 / 230, is not measured.

Done before this direction, kept (they are the MMU's either way): frames given back after the
quiet (mmu.md B2); the space the 32-bit default (B7's first half); executor 0's state page and
tables out of the guest's space (`ownLayout`'s `stateAt`); one account of the RAM's frames
shared by every process and executor over one memory (`ramHeader`, `slotAt`, `takeRun`,
`giveBackAll`; core's `frames.js`, moved into Cellar in stage 1).

Stage 1 as it stands (measured 2026-12-04, Doom 3's demo in play, the stand `run.ps1` at ~306 s,
one run each, this VM, hardware adapter; renderer private commit / working set, MB):

| | stand (2 GiB bottle) | 512 MB bottle |
| --- | --- | --- |
| mmu cf14cb881 | 2 080 / 1 616 | 2 136 / 1 936 |
| one-ram db6704f23 | 1 910 / 1 447 | 1 333 / 1 285 |
| the guest memory (one-ram) | 564 committed, 2 048 reserved | 512 committed, 512 reserved |

Invalidated (2026-12-04): those one-ram runs did not play. On the stand every frame was black,
the GPU refusing them (a GL vertex buffer made 4 bytes long, `gl-buffer:1023`); in the 512 MB
bottle the guest's heap was refused, the run's cache holding 186 MiB of the same RAM and giving
none back. Neither was in one-ram's runs before the cache moved into the guest's memory.
Measured again with mmu 03d33128f merged, two runs each (MB): stand 1 945 / 1 864 and
1 729 / 1 669, still black; 512 MB 1 355 / 1 276 and 1 304 / 1 221, still refused. mmu
03d33128f: stand 1 904 / 1 640 and 1 771 / 1 536; 512 MB 1 821 / 1 583 and 1 981 / 1 706.

Fixed since (each with a test that fails before): the graphics worker wrote read-backs and
occlusion counts, read OpenGL lends, and OpenGL's command reader read its ring, at guest
addresses rather than where the frame table puts them; a lender kept a stale view; a view of the
grown memory sent before a worker's root was ready was lost; a growth under a call split the
call's record; a heap block past the virtual-memory threshold shared frames with its neighbours;
the cache's 224 MiB budget is gone where it is guest memory (Cellar counts a paged segment
whole), and a space's tables are the machine's. Doom 3 again, one-ram 7ef9aada9 (MB, frames in
400 s, the end frame): stand 1 655 / 891, 260, still loading at 400 s; 2 046 / 1 944, 468, in
the level at 1 fps (a third stand run did not start: the page did not answer); 512 MB 1 724 /
1 554, 437, and 1 999 / 1 684, 701, both in the level at 2 fps, `losses` empty in all. The
guest runs at a third to two thirds of mmu's instructions in the same time (26 to 57 billion
against about 80); resident is above 1 500 MB in three of four. Not measured yet: where the time
goes.

With loose stacks on in a space (the third path fixed) and lends held to the memory the
worker was sent, one-ram 4ba271d5d against mmu c89da1f7b (MB committed / resident, frames in
400 s, guest instructions in 300 s; every end frame the level, `losses` empty; the machine's
load said beside each, other agents running): 512 MB one-ram 1 561 / 1 510, 1 489, 76.2
billion and 1 624 / 1 571, 1 575, 76.5 billion (load 8-18 %); mmu 1 905 / 1 652, 1 673, 79.0
billion and 1 908 / 1 625, 1 593, 77.9 billion (load 5-46 %, an earlier hour). Stand one-ram
1 859 / 1 771, 1 484, 76.4 billion (load 8 %); mmu 2 336 / 2 062, 1 207, 70.8 billion and 2 221
/ 1 937, 1 435, 73.9 billion (load near 100 %). The guest runs as fast as mmu's; committed is
lower in every run; resident is at or past the 1 500 MB gate (1 510 and 1 571 at 512 MB, 1 771
on the stand).

One memory in the renderer (no Cellar memory beside it): the run's guest memory, Cellar's
`openPages` in its first page, the keeper on `pageArena` of it, the main process's frames and
tables pages of it, growing with what is given. Frames presented in the 400 s: 1 075 against
1 422 at 2 GiB, 1 192 against 1 755 at 512 MB, with loose stacks then off in a space; two loose
stack paths that read elsewhere under moved frames are fixed since, and a third (a register the
plan took for the stack, the block entered with data in it); loose stacks are on in a space.
A process in a worker of its own runs in the run's memory too (its account of pages opened
again there). Not yet: the page file inside Cellar (stage 2).

1. **The guest machine in Cellar.** Cellar owns the run's one memory, the bottle's size; the
   guest's RAM is its frames, given and taken through Cellar's page arena (atomic, shared by every
   thread, in the memory's own header: `openPages`, what core's `frames.js` did). Every
   process's frame table maps into those frames; a process's tables are a run of them (13); the
   keeper's segments and its records are runs and ranges of the same memory, so the cache is
   guest memory and the renderer holds no memory of Cellar's beside it. Tests first: Cellar's page
   arena (never a page twice across threads, runs from the top, pages given once zeroed), then a
   process and the keeper in one memory (core), then the walk: one memory, its committed bytes the
   bottle's. Spare memories and the per-process memory go.
2. **The page file inside Cellar.** A cold frame goes to Cellar's disk and comes back on a fault
   (mmu.md step 8), Cellar deciding hot and cold for guest frames and cache bodies alike, under one
   limit, the RAM.
3. **The memory layer is Cellar.** What core's memory layer keeps (regions, accessors, holds) reads
   and writes through Cellar's memory; the layer is a thin face over it.
Not in it: a wide window's memory64 RAM (64-bit) stays its own memory; a 64-bit process in the
4 GiB layout until mmu.md B5.

## Open for the owner

- Decided (owner, 2026-11-30): the page file is twice the RAM, at most 8 GB (512 MB -> 1 GB,
  1 GB -> 2 GB, 4 GB -> 8 GB). Where the launcher shows it is still open.
- Whether `gc-nudge.js` (a throwaway allocation that makes the collector run) stays.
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
| `layers/graphics/webgpu/internal/fake-device.fixture.js:372,792,1025` `ownedBuffer` | graphics: the fake (test) device's texture and buffer bytes | texture or buffer size | tests' thread | 8 (not a run's memory; the owner decides) |
| `layers/kernel/module.js:35` SAB | kernel: the module fence | 4 bytes | engine | 6 |
| `layers/log/internal/journal.js:155` `createJournalMemory` | log: a journal's memory (through `shared-journal.js`) | `bytes`, 1 MiB by default | any layer's thread | 6 |
| `layers/log/internal/metrics.js:64` `createTableMemory` | log: a layer's published metrics table | rows x columns | any layer's thread | 6 |
| `layers/log/internal/shared-journal.js:41` `createJournalMemory` | log: journal records | `bytes`, 1 MiB by default | any layer's thread | 6 |
| `layers/log/internal/shared-journal.js:120` `ownedBuffer` | log: journal dictionary | 512 KiB by default | any layer's thread | 6 |
| `layers/win32/user32/manager.js:99` SAB | user32: the window cells | `WINDOW_CELLS.length` x 4 | engine | 6 |
| `process/beside.js:224` `createLinkMemory` | process: the link to the run cache | `CACHE_CALLS`, 256 words x 8 slots | process | 6 |
| `process/run-cache.js:161` `openKeeper` | process: the run cache's keeper (segments of 16 MiB, records, names), under the 224 MiB cache account | 16 MiB per segment | engine | 5 |

42 baselined, 6 allowed.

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
