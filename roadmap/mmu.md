# The MMU

Status: plan for steps 3-8; steps 1-2 landed in cork on the `mmu` branch (`2f198a5`, `7468778`,
`df9f6a2`, `99354c6`). 2026-12-01. Part of [one machine](one-machine-buffer.md), task 2b. The
design below was argued through with an outside review and confirmed; numbers marked *estimate*
were not measured.

Why: the bottle's RAM must be smaller than the guest's address space. Programs reserve far more
than they touch (an engine reserves 512 MB chunks and writes a little of each), WebAssembly cannot
give a page back to the system, and a phone will not reserve 4 GiB. So a guest address is virtual
and a table maps it into the RAM.

## The contract

- **Table.** One dword per 64 KiB frame of the 4 GiB space (65 536 entries, 256 KiB, in guest
  memory at `mmuAt(layout)`): the *delta* `physical - virtual` (mod 2^32). A delta is a multiple of
  64 KiB, so its low 16 bits are free. **Bit 0, CHECK**: the frame needs a closer look - unmapped,
  paged out, or holding a page that is not readable. An entry with CHECK is never added to an
  address, on any path. An entry without it means: every page of the frame is resident and
  readable, and `address + entry` is where its bytes are.
- **Unmapped** is an entry with CHECK pointing at the null frame (one physical frame, never
  written). Every path that meets CHECK takes the slow path, which reads the 4 KiB page flags.
- **Page flags** stay virtual and 4 KiB (protection, code, watch). `PageFlag.SEAM` marks the last
  page of a frame whose next frame does not follow it in the RAM.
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
4. **The stack's window.** The thread's state holds its stack run's bounds (`stackLo`, `stackHi`:
   the committed, readable and writable part of a B13 run; 0 and 0 where there is none). The
   emitter knows esp's offset from the region's entry where the code moves it by constants (push,
   pop, call, ret, `add`/`sub esp, imm`); it proves a window `[esp - K, esp + K]` at the prologue
   and every stack access whose offset falls in it uses the delta. An access outside the window,
   or after esp is moved anywhere, re-proves (a compare against the bounds) or takes the
   per-access path. A guard page or a decommit inside the stack shrinks the bounds, never the run.
5. **Tests.** `emit/frames.itest.js` gains: frames with CHECK (unmapped, mixed: one page
   inaccessible), whose reads fault precisely, translated as interpreted; two equal CHECK entries
   side by side; a stack outside its run (a fiber: esp moved into ordinary memory) - the variant
   runs and the results match. Each new case is shown to fail with its check removed.

### 4. cork: fewer lookups (measured, kept only if they pay)

1. **Edge deltas (φ).** A pre-emission pass collects, for each consumer, the base and the window of
   bytes it needs; forward, which deltas hold on each block's entry. On an edge whose incoming base
   lacks it, the edge loads it (the group's check) or the consumer checks once. One local per
   carried value, the producer and the join sharing it. Start with one carried delta per region,
   for an unchanged base across a multi-block loop.
2. **The limit check** for a pointer moved by a known step `s` across blocks: the slot holds the
   delta and `advance_limit = last - s` (computed without overflow; `-s` symmetric with the lower
   bound), and the old `p` is compared before the step. `refill` on a miss looks at up to 8
   neighbouring entries for the run with the same delta (no table of run ends). For a variable step:
   `first` and `span`, `u32(p - first) <= span`. One slot per region at first.
3. Each counted alone and together. Profile first how the left lookups split: a delta already on
   every incoming edge, a monotonic stream in a known run, an arbitrary new value
   (`dbg/lookup-floor.mjs` is the start of such a profile; make it a tool under `tools/` with a
   catalog entry if kept).

### 5. core: the shootdown

Cooperative, per address space; 0 instructions on an access.

1. A generation, a bit `MMU_PENDING` in the existing interrupt poll, each Worker `ACTIVE` or
   `OUTSIDE`, a short lock (Atomics) over entry, exit and closing the entry.
2. A change closes the entry and raises the bit; each active Worker finishes its instruction, saves
   its state and **leaves the region** (its locals die), then marks itself `OUTSIDE`; the table,
   flags and SEAM change as one; the generation moves on; the entry opens.
3. A Worker that blocks in a helper is `OUTSIDE` only once it holds no physical address. A host
   loan (a buffer lent in place) is a holder too: it is pinned and waited for.
4. **A commit that only adds access** goes without a barrier: writers serialised, the frame's data
   and flags written, a conservative SEAM kept on the neighbour until the next barrier, the table
   entry last; the slow path reads entry and flags as one consistent snapshot. Replacing a frame,
   narrowing rights, freeing, moving and paging out go through the barrier.
5. **Tests**, deterministic (a test hook stops a Worker at a point):
   - A has computed its physical address, B moves the frame, A stores: the store is in the new frame;
   - a neighbour Worker writes across a frame boundary while a commit publishes: the write takes the
     exact path and sees a consistent state, never a stale physical address.

### 6. core: the frame allocator and the host through the table

1. Bitmap of the RAM's frames and a tree over it (each node: free prefix, suffix and longest run;
   leaves of 64 frames). A contiguous run in at most 7 levels; a refusal at once.
2. Stack reserves (B13) taken from the top of the RAM, with headroom for a burst of threads; other
   frames from the bottom, single frames from partly used leaves first.
3. `accessors.js` through the table; `readBytes`/`writeBytes`/`fillBytes` split at frames; `window`
   and `shared` lend only a physically adjacent range, pinned while lent, else pieces or a buffer in
   guest memory - never a copy outside it.
4. Compaction in the background, a batch of frames per shootdown, never pinned frames or stacks.
5. 64-bit: past 4 GiB the table holds physical frame numbers with tags; the next frame follows when
   `pfn_next == pfn + 1` (checked without overflow, both valid). The far table folds into it.

### 7. core: real mapping

Commits take frames from the allocator, not their own address; the memory's `maximum` is the RAM.
`wrapIntoRam` (the RAM mask on untested reads) goes: under the table a high address would alias a
low one. The one-machine validator reads zero for guest memory outside the bottle.

### 8. The page file

A frame goes to Cellar's `evict` under the barrier (its pages `EVICTING`, every access to them the
slow path, the frame pinned until the I/O ends, the entry CHECK); a fault `restore`s it into any
free frame. An I/O completion carries the mapping's generation: one that outlived a `free` or a new
commit restores nothing. A host loan writing to the frame is waited for before the snapshot; an I/O
error keeps the data resident. The unit is the 64 KiB frame; each 4 KiB page's commit, protection
and guard state is kept and restored.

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
