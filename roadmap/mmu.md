# The MMU

Status: plan for steps 3-8; steps 1-2 landed in cork on the `mmu` branch (`2f198a5`, `7468778`,
`df9f6a2`, `99354c6`). 2026-12-01. Part of [one machine](one-machine-buffer.md), task 2b. The
design below was argued through with an outside review and confirmed; numbers marked *estimate*
were not measured.

Why: the bottle's RAM must be smaller than the guest's address space. Programs reserve far more
than they touch (an engine reserves 512 MB chunks and writes a little of each), WebAssembly cannot
give a page back to the system, and a phone will not reserve 4 GiB. So a guest address is virtual
and a table maps it into the RAM.

## Glossary

- **Space** - the program's addresses (2 GiB, 4 GiB large-address-aware, more at 64 bits).
  **RAM** - the bottle's memory, one wasm memory; smaller than the space.
- **Frame** - 64 KiB of the space. **Frame table** - one dword a frame, at `mmuAt(layout)`.
  **Entry** - that dword, Cellar's format (`frame-table.js`): **delta** (where the frame lies in
  the RAM, less its address) and bits in its low half. **CHECK** (bit 0): look closer - not
  mapped, on disk, trimmed, or a page in it closed (CLOSED, OUT, TRIMMED say which).
  **SEAM** (bit 1): the next frame does not follow this one in the RAM. A delta is
  `deltaOf(entry)`, the entry less its low 16 bits; `& ~3` holds only where CHECK is clear.
- **Null frame** - the frame an unmapped entry points at; read as zero, never written.
- **Backed** - a frame of the space given a frame of the RAM (`back`, `backRange`).
- **Page** - 4 KiB; its flags (closed, held, code) are virtual and live apart from the table.
  **Held page** - closed to the guest's writes while another thread reads it in place (a lend).
- **Region** - a run of guest code translated as one wasm function; **module** - the wasm module
  holding one or more regions. **Overlap** - one guest block translated into several regions.
- **Fast path / slow path** - an access whose entry has no bits goes straight to the RAM; one
  with a bit goes through the page flags, the seam or a fault.
- **Executor** - a worker that runs guest threads (e0 the process's own, e1.. others);
  **slice** - one turn of a thread on it; **placement** - which executor a thread is on.
  **Crossing / trap** - a host call from translated code; from an executor it waits for the
  process to answer.
- **Machine account** - the guest's memory (the bottle: guest, cache, keeper), bounded by
  `machineMemory`. **Tab account** - the engine and translation, bounded by `tabMemory`.
  **Weight** - what a byte of a translated module is counted as in the tab account (x14).
- **Space mode** (`cpu.space`) - the memory is the RAM from the start, frames given as asked.
  **Growing memory** - the older mode: the memory grows to the highest address given.
- **Quiet / epoch** - a frame given back only after every other executor left its slice.
- **Commit limit** - the RAM and the page file together (step 8).

## What we know, and why

One line a cause, found by measurement, with its date; a line wrong later is struck, not deleted.
Doom 3's demo (bundle 3f84befac918afe335547b36) on this VM unless said.

- **The tab near 4 GB** (2026-12-03): the live translated modules, ~200 MB of wasm that V8 turns
  into several times that of code, each executor holding its own; nothing bounds them since the
  machine's account is the guest's alone (tab account without a limit).
- **Translated code is large** (2026-12-03): 177 bytes of wasm an x86 instruction on mmu against 93
  before the MMU work - the entry's load and tests inline at every access (plan A5).
- **The same code translated many times** (2026-12-03): a guest block lies in 4.3 regions on
  average (7.5 before the MMU work), hot short routines (0x3f9ef3e-0x3f9ef74) in 488-718 regions.
  The translator's, older than the MMU; worked on apart.
- **`malloc failure`, `LoadTGA`, `couldn't load game dynamic library`** (2026-12-03): the engine and
  translation were charged to the machine's account, the guest's 2 GiB; split (the machine's
  account is the guest's memory, the tab's carries the engine and translation).
- **0-1 fps with translation capped** (2026-12-03): the hot code did not fit half the machine
  (A294, withdrawn) and was translated again without end.
- **Modules let go with no limit in the way** (2026-12-03): a module entered only by tail calls
  looked cold and was parked; each function now marks its module as entered (f3e7ded77).
- **An access violation after the level loads** (2026-12-03): a page held for the graphics
  worker's read, opened meanwhile by another thread, was taken for closed (1bb158e40).
- **Low fps measured in a headed browser** (2026-12-03): a window in the background is throttled;
  speed is measured headless (`game.mjs`, or the launcher in `--headless=new`).
- **Host calls cross workers** (2026-12-03): the main thread runs on executor e2, every
  glDrawElements (~30 000 a second, ~1 100 a frame) crosses to the process, e2 waits ~35% of
  its time; 25-32 fps in the level, headless launcher.
- ~~**Fewer instructions translated on mmu**~~ (2026-12-03): wrong - the loop's pointer wrapped to
  0 and the read of the null page faulted on mmu (as it should, CHECK on a closed page) while it
  read zeros before.
- **The fast path's code is small** (2026-12-03, cork-host, a 17-instruction loop of 8 loads and
  stores through registers, 200 000 rounds): 2 047 bytes of wasm on mmu against 1 813 before the
  MMU work (+13%), both 0.999 translated. The doubling an instruction in Doom 3 comes from other
  accesses (stack, fixed addresses, seams, slow paths) or from the two exports' regions differing;
  being looked into.
- **The table costs +56% of code** (2026-12-03, `tools/checks/emit-digest.mjs`, the same 6 486
  modules of the micro workloads' images and corpus sequences): 53 052 668 bytes of wasm before
  the MMU work (e912fdc), 82 835 297 on mmu. The fair measure: same input, no eviction or forming
  policy between them. (The exports' 93 against 177 bytes an instruction mixed in both.)
- **Machine code doubled, and not in the slow paths** (2026-12-03, `cork-asm.mjs --bin
  tree-x87.bin --at 0x401000 --listing`, arm64 V8): 1 039 machine instructions before the MMU
  work, 2 097 on mmu, 59 x86. The rare paths reduced to one exit leave 1 875. Each access's fast
  path is 8 instructions (`lsr, lsl, movz, movk, add, ldr, tst, b.ne`): the table's address
  (0x80358010) is no immediate on arm64 and is rebuilt at every access. Spills doubled
  (`ldr [sp]` 181 to 392, `str` 109 to 224). Wasm bytes mislead here: the rare paths moved into a
  shared helper cut 5.8% of wasm and raised machine code (272 to 368 on a load and a store).
- **Where the machine code goes** (2026-12-03, `cork-asm.mjs --bin <image> --at 0x401000 --hash`,
  arm64 V8, each part switched off in turn, not for use): tree-x87 1 097 before the MMU work,
  2 071 on mmu; vm-x87 2 039 and 4 173. Untested stack windows lost where esp is not proven
  (`stackRebased` clears `looseStacks`, fef9b6744): tree 586, vm 0 - and only 252 of the
  digest's 9 258 regions are rebased, so a stand artefact more than the game's cost. The reads'
  exits (CHECK, SEAM): tree 235, vm 865. The windows' frame test: tree 65, vm 445. What is left
  (vm 835) is each access's lookup and the registers it holds. No one part is the doubling.
- **The table's address held in an imported global** (2026-12-03, same stand): the fast path
  went from 8 instructions to 5 (`lsr, add lsl #2, ldr, tst, b.ne`), the totals did not move
  (tree 2 097 to 2 088, vm 4 173 to 4 184): the register it takes costs what it saves.
- **A bulk copy four bytes off in a frame with a closed page** (2026-12-10, Warcraft III's MPQ
  tables, `emit/closed-frame.itest.js`): `lookUpFrame`, which the `rep` bulk paths, the C runtime
  calls and the x87 state saves take, used the entry less its low two bits; a frame with a page
  closed (a reservation committed in part) carries CHECK and CLOSED, so every copy landed four
  bytes up. It takes the entry less its low 16 bits now (Cellar's `deltaOf`).

## The contract

- **Table.** One dword per 64 KiB frame of the 4 GiB space (65 536 entries, 256 KiB, in guest
  memory at `mmuAt(layout)`): the *delta* `physical - virtual` (mod 2^32). A delta is a multiple of
  64 KiB, so its low 16 bits are free. **Bit 0, CHECK**: the frame needs a closer look - unmapped,
  paged out, or holding a page that is not readable. An entry with CHECK is never added to an
  address, on any path. An entry without it means: every page of the frame is resident and
  readable, and `address + entry` is where its bytes are.
- **Unmapped** is an entry with CHECK pointing at the null frame (one physical frame, never
  written). Every path that meets CHECK takes the slow path, which reads the 4 KiB page flags.
- **Page flags** stay virtual and 4 KiB (protection, code, watch). SEAM, bit 1 of the entry
  (Cellar's `FRAME_SEAM`), marks a frame whose next frame does not follow it in the RAM; whoever writes
  an entry marks the seams about it (`markSeams`).
- **Reads** test no page flags on the fast path; **stores** always do (`checkAccess`).
- **A delta kept in a local** (stack, fixed address, group, loop stream, an edge's) was loaded
  without CHECK and covers a window of bytes proven readable when it was loaded. It lives until the
  region is left.
- **Crossing a frame.** A multi-byte access, a group's window or a stream's reach that crosses into
  the next frame goes direct only when both entries are without CHECK, their deltas are equal and
  the physical range does not wrap past the RAM's end; otherwise the slow path. Comparing raw entries
  is not enough (two CHECK entries may be equal).
- **The table changes only under a shootdown** (step 5), except a commit that only adds access
  (step 5, publication order).
- **A thread's stack reserve of up to 2 MiB is one run of frames**, pinned
  ([decisions B13](decisions.md)). A larger stack, a fiber's or a program's own is ordinary memory.

## Who reads guest memory

| Reader | Today (step 2) | With the MMU |
| --- | --- | --- |
| Translated code (`emit/memory.js`, `Body.guestAddress` / `framed`) | the table per access, deltas kept for stack, fixed addresses, groups, streams | the same, CHECK-aware, plus edge deltas and the limit check (step 3, 7) |
| Interpreters (`interp-wasm.c`, `interp.js`, `interp64.js`) | through the table (`at(a)`, `place`) | CHECK goes to the page flags; a fault is precise |
| Runtime readers of code (`state.js` `guestBytes`, `relink.js`, `emit-built.js`) | `frameDelta` | the same, CHECK-aware |
| The host (`layers/memory/internal/accessors.js`) | the address as the offset | through the table; `readBytes`/`writeBytes`/`fillBytes` split at frames |
| In-place views (`memory.window`, `memory.shared`) | a view of the range | a view of a physically adjacent range, pinned while lent; otherwise pieces |

## Steps

Each step lands on `mmu` as its own commits, with its tests, the cork suites green
(`npm test` and `npm run test:integration -w @bottlify/cork`), `typecheck` and `lint` clean, and
the docs it changes. A step that changes emitted code bumps `CACHE_VERSION` and records the
digest (`runtime/emitted.test.js`). A step that changes the cost of translated code is counted
(see *Measuring*) against the tree before it and the commit says the number.

### 3. cork: CHECK and the corrections to step 2

Acceptance covers layouts with a frame table: 32-bit processes and 64-bit processes in the
4 GiB window. The 8 and 16 GiB wide layouts keep their current direct mapping until step 6.

Before step 6 core publishes identity entries; only cork tests set CHECK. Until step 7 the
interpreter honours explicitly configured readThrough ranges even on a closed, tagged page.
Stores there still fault.

What step 2 does without the contract above, and must not:

1. **CHECK in every reader.** A single lookup tests bit 0 before adding (`test`/`jnz`, one `tbnz` on
   arm64): set, the slow path reads the page's flags in the region - readable, add `entry & ~1` and
   go on; not, fault precisely (the instruction not retired). A mixed frame must not leave the
   region on every read. Group checks, stream windows and the loads of cached deltas leave or fall
   back on CHECK. The interpreters and the runtime readers do the same.
2. **Crossing a frame** as in the contract: `framesApart`, `streamFrame` and the group's
   `sameFrame` today compare raw entries; they must also require CHECK clear (and, for step 6, no
   physical wrap).
3. **Region assumptions instead of the reservation contract.** Today the stack's delta rests on
   "a reservation is one run", which is wrong (a 512 MB reservation would need 512 MB of RAM). The
   region's prologue, and `loadState` after a call, verify what the region assumes: the stack's
   window (below) lies in the thread's stack run; each fixed-address frame it caches is without
   CHECK. A failed check leaves the region with an exit of its own; the runtime translates a
   variant of that region with the failed kind of caching off (a translation option in the cache
   key) and runs that variant from then on for the entry. No per-access test is added.
4. **The stack's window.** The thread's state holds its stack's bounds (`stackLo`, `stackHi`): the
   kernel writes them when it makes a thread (`cpu.setContextStack`; a harness running an image
   alone gives the host's `stack` option), and they name a run that is readable, writable and of
   one delta (B13) - so the check is the bounds alone, one unsigned compare. Of a stack whose
   frames came apart they name the row its top lies in (the host's `nameStack`). The emitter knows
   esp's offset from the last proof where the code moves it by constants (`stackWindow`; an
   instruction it does not model keeps esp unless it writes it). A proof is the region's entry,
   the point after an instruction that moves esp anywhere (`mov esp, ebp`, `leave`), the return
   of a call that leaves the region (esp as the callee left it: `ret 8` pops its arguments), and
   a block one proof brings at two offsets (`boundedStack`, `stackProofs`). A block several
   proofs reach takes each one's offset and is no proof itself; every proof proves the window of
   every offset the region reaches from any of them. After a wasm call esp is compared with the
   bounds the function kept beside its delta (`holdStackBounds`), so neither is loaded again. A miss
   leaves for the variant without the stack's delta. Only `[esp + disp]` takes the delta: an index's offset is not in the window.
5. **Tests.** `emit/frames.itest.js`: frames with CHECK (unmapped, mixed), whose reads fault
   precisely, translated as interpreted; two equal CHECK entries side by side; a fiber's stack
   (esp moved into ordinary memory across a frame's end, the push read back by its address) and a
   function's epilogue among the seeded forms, the gate's machine given its stack run. Each check
   is shown to fail the gate when removed.
6. **Done** (2026-12-02): instructions an iteration against the tree without the table, geomean
   1.68 (step 2: 1.55, without CHECK, the region assumptions or the stack contract); vm 2.15 /
   1.93, vcall 1.85 / 1.68, fmath 1.79 / 1.91, str 1.63 / 1.65, tree 1.96 / 1.76, crc 1.71 /
   1.65, sort 1.32 / 1.31, switch 1.36 / 1.53 (32 / 64 bits). Most of the rise is the proofs at
   every region entry of call-heavy code (tree, vcall): step 4's first target.

### 4. cork: fewer lookups (measured, kept only if they pay)

0. **Done** (2026-12-02): the stack's short proof. The kernel names a thread's stack through
   cork's `writeStackBounds`, which keeps beside the bounds the range esp may lie in for a window
   of `STACK_SLACK` (64 KiB) each side; a region whose window is within it checks esp against
   that range, one compare, and the bounds only when it misses. Geomean 1.684 to 1.672; tree
   1.96 to 1.86 and 1.76 to 1.66 (32 / 64).

1. **Edge deltas (φ).** A pre-emission pass collects, for each consumer, the base and the window of
   bytes it needs; forward, which deltas hold on each block's entry. On an edge whose incoming base
   lacks it, the edge loads it (the group's check) or the consumer checks once. One local per
   carried value, the producer and the join sharing it. Start with one carried delta per region,
   for an unchanged base across a multi-block loop.
2. **The limit check** (tried 2026-12-02 as pointer slots, did not pay: `negative-results.md`)
   for a pointer moved by a known step `s` across blocks: the slot holds the
   delta and `advance_limit = last - s` (computed without overflow; `-s` symmetric with the lower
   bound), and the old `p` is compared before the step. `refill` on a miss looks at up to 8
   neighbouring entries for the run with the same delta (no table of run ends). For a variable step:
   `first` and `span`, `u32(p - first) <= span`. One slot per region at first.
3. Each counted alone and together. Profile first how the left lookups split: a delta already on
   every incoming edge, a monotonic stream in a known run, an arbitrary new value
   (`dbg/lookup-floor.mjs` is the start of such a profile; make it a tool under `tools/` with a
   catalog entry if kept).

**Closed** (2026-12-02) at geomean 1.672. What looks the table up now is an access by index
(`a[i]`, `table[x]`) or through a pointer that changes every step (a bytecode's pc, a vtable):
pointer slots, the limit check across blocks, paid nothing there and cost the regions whose
register held a count first (`negative-results.md`); edge deltas would serve an unchanged base
without an index, which the region's groups already cover. Reopen with a profile of a title's
frame that says otherwise.

### 5. core: the shootdown

Cooperative, per address space; 0 instructions on an access.

**Freeing done (2026-12-03) without a barrier:** a frame taken from the table goes back to the
arena only once every other executor that was inside a slice has ended it (Cellar's quiet,
`openQuiet`, a section each thread enters and leaves around a slice): a region running on keeps
writing the frame it loaded, which nobody has been given yet, and no one waits. Moving a frame
and paging it out (step 8) still need the barrier below, as a write after the copy would be
lost. Not yet: the deterministic test of 5 (a hook that stops an executor at a point).

1. A generation, a bit `MMU_PENDING` in the existing interrupt poll, each Worker `ACTIVE` or
   `OUTSIDE`, a short lock (Atomics) over entry, exit and closing the entry.
2. A change closes the entry and raises the bit; each active Worker finishes its instruction, saves
   its state and **leaves the region** (its locals die), then marks itself `OUTSIDE`; the table,
   flags and seams change as one; the generation moves on; the entry opens.
3. A Worker that blocks in a helper is `OUTSIDE` only once it holds no physical address. A host
   loan (a buffer lent in place) is a holder too: it is pinned and waited for.
4. **A commit that only adds access** goes without a barrier: writers serialised, the frame's data
   and flags written, a conservative SEAM kept in the neighbour's entry until the next barrier, the table
   entry last; the slow path reads entry and flags as one consistent snapshot. Replacing a frame,
   narrowing rights, freeing, moving and paging out go through the barrier.
5. **Tests**, deterministic (a test hook stops a Worker at a point):
   - A has computed its physical address, B moves the frame, A stores: the store is in the new frame;
   - a neighbour Worker writes across a frame boundary while a commit publishes: the write takes the
     exact path and sees a consistent state, never a stale physical address.

### 6. core: the frame allocator and the host through the table

1. Frames come from the arena's allocator (`kernel32/heap.js`, `createHeapAllocator`), 64 KiB
   aligned, as a 64-bit process's far chunks already take theirs (`kernel32/far-space.js`): one
   allocator of the RAM. A bitmap and tree of frames of their own was written (`71e26fd`) and
   taken out again: a second allocator of the same bytes.
2. Stack reserves (B13) taken from the top of the RAM, with headroom for a burst of threads; other
   frames from the bottom, single frames from partly used leaves first.
3. `accessors.js` through the table; `readBytes`/`writeBytes`/`fillBytes` split at frames; `window`
   and `shared` lend only a physically adjacent range, pinned while lent, else pieces or a buffer in
   guest memory - never a copy outside it.
   Done for the host's own reads and writes (2026-12-02): `cork-host.js` puts each through the
   table (`placed`), a span across frames apart in pieces, as far chunks go; what is made of
   bytes is still dropped by their address. So do the memory layer's dword reader and its
   shared-word load and swaps (`cpu.placed`), and the command rings (`pinnedRun` once, when a
   ring is made: its block and ring each pinned and whole in the RAM, else read through the
   memory), and
   the graphics worker's lending: the lender and the borrower find a range by the table in the
   same memory (`framesAt`, `placeOf`), and a range over frames apart is not lent. Nothing
   reads the RAM by the guest's address now but through the table.
4. Compaction in the background, a batch of frames per shootdown, never pinned frames or stacks.
5. Introduce the frame table for the entire wide window here, including its lower 4 GiB.
   64-bit: past 4 GiB the table holds physical frame numbers with tags; the next frame follows when
   `pfn_next == pfn + 1` (checked without overflow, both valid). The far table folds into it.

### 7. core: real mapping

The 64-bit process has it past 4 GiB already: `far-space.js` places reservations in a far space
no memory holds and gives each committed 64 KiB chunk a frame of the arena, the cpu layer's far
table sending accesses there. Step 7 is the same for the low 4 GiB through the frame table: a
reservation anywhere in the space, a commit's chunks given frames, the table written; the far
table folded into the frame table (step 6.5). In order:

1. The table made whole when the memory is: every frame past the RAM's direct part maps to the
   null frame with CHECK (one 64 KiB frame of the RAM no one is given, its pages INACCESSIBLE),
   not to itself past the memory's end.
2. `wrapIntoRam` goes from untested reads: an address plus its entry always lies in the RAM.
   Done with 1 (2026-12-03), but for a growing memory, whose RAM and system page move as it grows:
   a read past the RAM faults; the system page (`readThrough`) is mapped where the host keeps it
   (`mapFramesThrough`); the read folding (`wrappedFirst`, `boundedRead`) is gone with its gates.
3. **Done: SEAM moves into the table entry, bit 1** ("the next frame does not follow this one in
   the RAM"). As a page flag (`PageFlag.SEAM`, 128) it is the host's `PAGE_HELD` bit, and a seam
   would read as a held page (cleared, or waited on for ever) once the table is written for real.
   In the entry it is written with the delta in one store. Then: a single read tests the entry
   against CHECK | SEAM (no separate across-frames test), a store tests its entry as well, every
   delta kept in a local is masked `& ~3`, the group's and the stream's window leave on SEAM where
   they cross the frame's end, the interpreters (`interp.js`, `interp-wasm.c`, rebuilt) and the
   host mask `~3`, `scrambleFrames` writes the bit, `PageFlag.SEAM` goes.
   Measured 2026-12-03 with the stack window of the block entered (313448f), `run-count.mjs`
   under qemu 8.2.2 on the build server, 100 warm and 20 counted iterations, one run (the
   count repeats to the instruction), against the tree without the table: geomean 1.572
   (step 4's close 1.672; that tree in the same run 1.734). 32/64: vm 2.33/1.86, vcall
   1.66/1.46, fmath 1.54/1.80, str 1.53/1.54, tree 1.87/1.65, crc 1.48/1.48, sort 1.31/1.25,
   switch 1.33/1.39. A window's check (a group's, a stream's) then tests the entry's two
   bits in one branch and looks at CHECK and SEAM only past it: geomean 1.460, every workload
   cheaper (32/64: vm 2.05/1.68, vcall 1.55/1.41, fmath 1.42/1.50, str 1.39/1.43, tree
   1.66/1.53, crc 1.42/1.43, sort 1.28/1.23, switch 1.24/1.32).
4. **Done (2026-12-03) for a memory that does not grow** (`cpu.grow: false`, the memory its
   RAM): a 32-bit process's far space runs from its RAM's end to the system page (`farSpace`,
   `mapped`; the kernel ends it where the user space ends), `mapFar` writes the frame's entry
   through `mapFrame` - an arena frame, or the null frame with CHECK when taken back - SEAM
   on the frame before it and on itself while it changes. Its pages carry their own flags.
   `far-space.js` places a reservation of 256 MiB or more there, and one the arena has no room
   for; `far-reservations.itest.js` reserves three of 512 MiB past a 256 MiB RAM and commits
   64 KiB at a time from the end, so the frames lie apart and every quadword across a line
   crosses a seam (fails with `mapFrame`'s seams left out). A 64-bit process's low 4 GiB needs
   none: its large reservations go past 4 GiB already.
5. **A 32-bit memory that grows** (the default) commits a page where it lies, its length the
   highest address committed: three reservations of 512 MiB past a 256 MiB budget commit
   nothing (`far-reservations.itest.js` says so). Measured 2026-12-03 (`createApp`, a 256 MiB
   bottle): `hello.exe`, given 774 KB, holds 256 MiB - its first heap block at 0x0c036040 grows
   the memory to the next power of two past it; `threads.exe` (2.9 MB) and `crtdata.exe` the
   same. The memory's length is the highest address given, not what was given.
   Next, its RAM the bottle and its space the program's 2 GiB, no frame its own address:
   - the RAM's frames are the host's, a bitmap over the RAM (cpu layer): here the arena is
     the virtual space, so it cannot also hand out the RAM - unlike 6.1's 4 GiB layout,
     where the arena is the RAM and one allocator serves both;
   - a range is backed where it is given today: `reach(end)` becomes `back(from, to)` at
     its callers (a heap's growth, VirtualAlloc's commit, far-space's chunks, the startup
     arena, the engine's code, the system page), each frame taken zeroed and mapped
     (`mapFrame`); a host write to a frame not backed backs it, and says so once;
   - a release gives the frames back after `afterQuiet` (step 5);
   - the stack runs (B13) contiguous frames, the engine's tables past the RAM (its range in
     the guest's space, `engineAreaFor`, goes), `wrapIntoRam` and `cpu.grow` go.
   Done so far (2026-12-03): every caller names its range (`back`, 1b830e0); the host's
   `space` mode (`cpu/internal/frames.js`, `backRange`): no frame of the space backed at the
   start but the engine's, `back` takes the RAM's frames (its own number where free),
   `pageAccess` keeps the program's word for a frame not backed;
   `cork-host.test.js` stores, reads and crosses a seam past the RAM on all three tiers, and
   a frame not backed faults. On the way: the translator read the code it forms by its
   address, not through the table (the translated tier failed). `createApp` takes the mode
   with `cpu.space` (ccf542a; off by default): `space.itest.js`, `far-reservations.itest.js`.
   The core integration suite with it on by default (2026-12-03, this machine, one run):
   816 pass / 53 fail against 826 / 34 off. Besides tests of the growing memory itself
   (a memory that holds what is committed, executors' pages cut from the heap, /3GB and
   4 GiB large-address-aware layouts) and memory64 noise, these fail and are next:
   a thread pushing past its stack stops on the overflow; a system module's base whatever
   order modules load in; a later process takes the machine's layout; a library the memory
   has no room for fails to load; d3dx9_30/_43 with msvcrt; the multi-executor ones (a
   thread's own executor kept, two threads opening theirs, eight executors, the TSC on
   every executor, a pinned process); a parent's calls in its child (seed 5).
   Each file again alone, on by default: the overflow fixed (a3a69fd); system modules,
   d3dx9, cross-process, lazy libraries and most executors' files pass; left are
   `executors-chains` (5), `executors-functions` (1), `machine-memory` (2: a library with
   no room, four children) and the growing memory's own tests. The executors' cause: each
   executor's host has its own `frames` and `backedFrames`, so two executors give the same
   RAM frame (a write lands past the RAM). Done (5332e84): the account in the RAM's last three
   frames, shared, taken with Atomics; `executors-chains` 15/15 with `cpu.space` on.
   Left on by default: `machine-memory.itest.js` (a library the machine has no room for; four
   children past a 1.25 GiB machine) and the growing memory's own tests. Not a defect but a
   decision for the owner: each process's memory is its whole RAM from its start, and the
   machine's account (`--memory`, by length) takes that for every child a setup or launcher
   starts, where a growing memory took what each held. Either a child's RAM is its own
   smaller figure, or the machine counts frames given rather than length, or the default
   stays growing for processes started beside another.
   Every region known before it is used (2026-12-03, the owner: the MMU needs all of them
   known in advance): a host write backed what it wrote, so a region nobody declared took
   frames silently, and a stack's frames below the one its top was written into were never
   backed (a thread 256 KiB down its stack faulted, `space.itest.js`). Now `memory.register`
   backs a region whole (an image, a stack, the thunks, the system page, the engine's code);
   a heap and the far space are `RegionKind.ARENA`, backed block by block by their
   allocator; a host write into a frame not backed throws (`cork-host.test.js`), and zeroes
   there are skipped (a frame is zero when given), so a reservation zeroed holds nothing.
   `threads.exe` is given 10 MiB of frames (its stacks whole), under 8 MiB before.


Commits take frames from the allocator, not their own address; the memory's `maximum` is the RAM.
`wrapIntoRam` (the RAM mask on untested reads) goes: under the table a high address would alias a
low one. Remove readThrough: map KUSER_SHARED_DATA to an allocated frame, read-only to
the guest and writable by the host. The one-machine validator reads zero for guest memory outside the bottle.

### 8. The page file

A frame goes to Cellar's `evict` under the barrier (its pages `EVICTING`, every access to them the
slow path, the frame pinned until the I/O ends, the entry CHECK); a fault `restore`s it into any
free frame. An I/O completion carries the mapping's generation: one that outlived a `free` or a new
commit restores nothing. A host loan writing to the frame is waited for before the snapshot; an I/O
error keeps the data resident. The unit is the 64 KiB frame; each 4 KiB page's commit, protection
and guard state is kept and restored.

Where it lives (the owner, 2026-12-03): virtual memory over one shared buffer is not Bottlify's
alone, so its generic part goes to Cellar, once it has settled here. Built first in this tree as one
module importing nothing from core: the frame table's format (`delta | SEAM | CHECK`, `mapFrame`,
`markSeams`, the null frame), the RAM's frame account (Cellar's `openPages`, once `cpu/internal/frames.js`), quiescence
(now Cellar's `openQuiet`), the page file (64 KiB slots in OPFS laid out at the bottle's start,
`evict`/`restore` with a generation, a frame pinned during its I/O), one eviction across everything
Cellar holds under the machine's budget, and commit charged apart from residency. Once it passes
the games it moves to Cellar whole, with its tests, under a generic API (a body in a given place of
the shared buffer that goes to disk when cold and comes back into a place the caller names); cork
keeps how code reads the table (the emitter, the interpreter, whose prebuilt bytes test `entry & 3`,
so the entry's bits are a contract between the two), core keeps Windows (`VirtualAlloc`, protection,
the commit limit `GlobalMemoryStatusEx` reports).

## Finishing (plan, no code yet; 2026-12-03)

Where it stands: the table everywhere, 32 and 64 bits, every tier; `cpu.space` (the memory the
bottle's RAM, frames given as asked) works behind its option. The owner's rulings (2026-12-03):
the MMU has one mode, a memory laid out in advance - every frame of the space known to be in the
RAM, on the disk (the page file, step 8) or not given - so whatever reads or writes it, the guest
or the host, goes through the table to the RAM or has the frame brought back from the disk when
it is asked for. A region declared is committed, not necessarily resident. A process's size is
set when it starts and never changes; the machine's account by length is then right, and the
growing memory goes. The commit limit is the RAM and the page file together, both laid out when
the bottle starts, as on Windows: a bottle of 512 MiB with a page file of 1.5 GiB lets its
programs commit 2 GiB (`GlobalMemoryStatusEx`: 512 MiB physical, 2 GiB of page file), the RAM
holding what is used now and the page file the rest; a frame moves between a frame of the RAM
and a slot of the page file (64 KiB each) as it is asked for. A commit is charged against the
limit; a frame takes the RAM only while it is resident. Open: the cost, 1.460
instructions of the tree without the table, never timed in a browser. The target (the owner,
2026-12-03): about 1.3 on the stand, judged by a game's frame time, which is not all memory
accesses - a stand workload is almost nothing else.

**A. The cost** (decides whether the table can stay on everywhere)

1. Time, not instructions: the eight stand workloads at both widths timed on V8 (node, the
   server, medians of 10, both trees), then in Chrome. The count does not see a load's latency
   either way; the decision is taken on time. An iPhone waits until the translator's code is no
   longer bloated (the owner, 2026-12-03): its numbers now would measure the overlap.
2. Attribution, each part switched off alone and counted (`run-count`): the entry load, its bits'
   test, the window test, the stack's proof at block entry. A tool under `tools/translator/`
   with a catalog entry, not a `dbg/` script.
3. Levers, chosen by 2 and each kept only if it pays (`negative-results.md` otherwise): a delta
   kept in a local for an indexed access while its frame stays the same (a compare in place of a
   load and a test); a run of frames with one delta checked once per run (`refill` over runs,
   deferred until now); for vm, the bytecode pointer's frame held across the dispatch loop.
   Gains *estimate*, none measured.
4. A game's frame timed with the table and without it (the bring-up recipes, several scenes:
   play, menu, load), 32 and 64 bits; this is what decides. If it falls markedly: to the owner,
   with the numbers. The
   tableless emission (`e.frames === null`) still exists, but switching it on is the growing
   memory again, with its 512 MiB reservations counted by length.

5. Code size (measured 2026-12-03, Doom 3's demo on the stand, its translations exported): the
   table nearly doubled the wasm an x86 instruction takes, 93 bytes before the MMU work (e912fdc)
   to 177 on mmu, with 433 and 479 MB of wasm in all. Each access carries the entry's load and its
   tests inline. The live modules (~200 MB of wasm, several times that of V8 code) made the tab
   ~4 GB. Lever: the checks and slow paths out of line, the fast path an entry load and one test.
   The regions' overlap (a block in 4.3-7.5 regions, hot short routines in hundreds) is the
   translator's, older than the MMU, and worked on apart.

**B. The model: size at the start, space by default**

1. Every region declared before it is used (`memory.register` backs it whole, a heap or the far
   space is an `ARENA` backed block by block, a host write into a frame not backed throws).
   Written; committed once the core integration suite matches the base file by file.
2. Frames given back: a release or a decommit (`VirtualFree`), a stack whose thread ended, an
   image unloaded gives its frames to the account after the other executors' slices (`afterQuiet`,
   step 5). A fixed RAM makes a leak of frames a failure, not a size.
   Done (2026-12-04): the host's `unback` unmaps a frame at once and gives its RAM frame after
   the quiet; the arena's allocator gives back the frames a freed block leaves whole (a heap
   block, a release, a far chunk), a decommit the frames of a reservation with no page
   committed, `memory.release` a gone thread's stack and an unloaded library; a frame with a
   page lent in place waits for its reader first (`cork-host.test.js`: a frame given back is
   not given again while another executor is in its slice; `heap.test.js`,
   `memory/module.test.js`, `space.itest.js`). Not yet: a process gone (its whole memory
   goes today).
3. A process's size at its start: the machine charges its whole RAM when it starts; a child the
   machine has no room for waits `machineWaitMs` and then fails to start as Windows fails a
   process with no commit left. `machine-memory.itest.js` rewritten for it: a library with no room
   is one the process's own RAM has no frame left for.
4. A large-address-aware 32-bit program's space is 4 GiB; the RAM stays the bottle's.
   Done for a bottle of 2 GiB or less (2026-12-11): such a program runs in a space by
   default (`memory-growth.itest.js`). Done for any bottle (2026-12-13): its RAM up to its
   4 GiB space, in a memory64 run's memory past 4 GiB as a 2 GiB space's is.
5. A 64-bit process in the same model: its space the 4 GiB window and the far space through one
   table (6.5's fold), its memory the RAM; below 4 GiB the fast memory32 layout stays.
6. Stacks as runs of contiguous frames (B13), so the stack's proof holds across a frame's edge.
7. `cpu.space` the default, then the growing memory removed: `engineAreaFor`, `wrapIntoRam`,
   `cpu.grow`, `readThrough` (the system page an allocated frame, read-only to the guest), the
   growing memory's tests rewritten for the space or removed; docs (`configuration.md`,
   `cork.md`, the limits) in the same change.
   First half done (2026-12-04): `cpu.space` is the default for a 32-bit program whose space
   is 2 GiB and whose RAM is 2 GiB or less, `cpu.space: false` the growing memory; a
   large-address-aware one keeps growing until B4. The growing memory's own tests and the
   machine account's (`machine-memory.itest.js`, by length) name `space: false` until B3.
   Done (2026-12-13): every process is a space and `cpu.space`, `cpu.grow`, `cpu.guestCharge`
   are refused as removed options; `engineAreaFor` and `readThrough` from the process's config
   went, and the growing memory with them from cork-host (`engineArea`, `growTo`, the wrap word,
   the moving system page). A memory of its own is left only to harnesses that build a cork
   host alone; the memory layer's `growing()` answers false for the heap, which still asks.

**C. What is left of the earlier steps**

1. Step 5's deterministic test: a hook stops an executor inside its slice; a frame freed is not
   given again until it has passed its next slice.
2. The acceptance list below: `lock cmpxchg` across frames apart against another executor's plain
   accesses; remapping an executable page drops its regions; a second view of one frame.
3. The page file (step 8) comes after A-C: the frame is its unit, and it needs B2 and C1.

Order: B1, A1 (it decides how hard A is), B2, B3, A2-A3, B4-B6, C1-C2, B7. Each step ends
solved or a dead end, with its numbers here.

## Acceptance (the MMU is done when all hold)

- `lock cmpxchg` across frames that are not adjacent, with another Worker's plain accesses to the
  same bytes: atomic as on x86.
- Remapping an executable page invalidates the regions translated from it, even with no write. A
  write through a second virtual address of the same frame (`MapViewOfFile` twice) is either seen
  by the code watch or listed as a known limit in the docs.
- The stand at 32 and 64 bits, the x86 corpus and the cork suites pass; the instruction count is
  recorded against the tree without the table.

## Measuring

Instructions an iteration under QEMU (`tools/translator/run-count.mjs --qemu DIR --root BASE --root
NEW --bits both vm vcall fmath str tree crc sort switch`), on a Linux x86-64 host with qemu 8.2.2
built with plugins (`./configure --target-list=x86_64-linux-user --enable-plugins`; DIR holds
`qemu-x86_64` and `qemu-plugin.h`). A run repeats to the instruction; time in a browser varies by a
fifth and is checked after, on V8 and on an iPhone, because a count does not see a dependent load's
latency. Where step 2 stands (2026-12-01, node 22): geomean 1.55 of the tree without the table; vm
2.12 / 1.75, vcall 1.58 / 1.60, fmath 1.65 / 1.83, str 1.49 / 1.52, tree 1.61 / 1.41, crc 1.55 /
1.56, sort 1.27 / 1.27, switch 1.32 / 1.45 (32 / 64 bits).

## Deferred until a profile asks

A physical cursor in place of the guest pointer in a loop; a two-level table with uniform 1-2 MiB
ranges; specialising an instruction on an arena; an early lookup after `mov p, [m]`; a table of run
ends for `refill`; read folding (`wrappedFirst`, `boundedRead`) under the table.
