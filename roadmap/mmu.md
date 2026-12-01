# The MMU

Status: steps 1 and 2 in cork, steps 3-5 plan. 2026-12-01. Part of [one machine](one-machine-buffer.md), task 2b;
the owner's decision and the cost measured there.

## The contract

- A guest address is virtual. A table maps each 64 KiB frame of the address space to a physical
  frame of the RAM: one dword per frame, the *delta* `physical - virtual` (mod 2^32), so an access
  is `address + table[address >>> 16]`. 65 536 entries, 256 KiB, for a 4 GiB space; the far table
  of a 64-bit process (`layout.js` `FAR`, which holds `frame - address + 1` today) becomes the same
  table past 4 GiB.
- An unmapped frame is not a zero entry: it maps to the *null frame*, one physical frame the memory
  layer keeps, never written (its pages INACCESSIBLE in the page flags). So a read that is not
  tested (cork reads no flags outside `precise`) never leaves the memory, and a store, which is
  tested, faults on the flags as it does now.
- Page flags stay virtual and 4 KiB: protection, code, watch are of the address, not the frame.
- 64 KiB is Windows's allocation granularity: a reservation starts on a frame, so a commit of a
  reservation takes whole frames, and a page within a frame never crosses one.
- A reservation lies in one run of frames, one after another in the RAM, so a stack is one run and
  every access through esp adds one delta. Where a frame's next one does not follow it, whoever
  writes the table sets `PageFlag.SEAM` on the frame's last page: an access across it is found by
  the flags' test and taken by the interpreter a byte at a time.
- The table does not change under running translated code: a region keeps the stack's delta, the
  deltas of the frames its code addresses fixed and a loop's stream's delta in locals, loaded where
  it loads the registers (on entry, back from a call). A remap happens outside translated code.
- The RAM is the bottle; frames are given by one allocator (the memory layer's), to the program's
  commits and to our Windows alike; the page file (Cellar's `evict` / `restore`) takes a frame back.

## Who reads guest memory, and how each translates

| Reader | Today | With the MMU |
| --- | --- | --- |
| Translated code (`emit/memory.js`, every access through `Body.guestAddress`) | the address as the offset | a group's check loads the delta once and each access adds it; an access no group takes looks the table up itself |
| The interpreter (`interp-wasm.c`, `interp.js`, `interp64.js`) | `ram + a` in `guest*`, `guestCopy`, `guestFill`, `fetched` | the same macros through the table; a string operation already stops at a page; `fetched` copies where an instruction crosses a frame |
| The host (`layers/memory/internal/accessors.js`; the port is built from it) | a view indexed by the address | each access through the table; `readBytes`/`writeBytes`/`fillBytes` split at frames |
| In-place views (`memory.window`, `memory.shared`: graphics lends, sound, file reads) | a view of the address range | a view where the range's frames are physically adjacent (the allocator gives a commit adjacent frames when it can); otherwise the caller's split, never a silent copy |

## Steps

Each lands with its tests; the gate for a fast path is a differential run against the identity table.

1. **cork: the table and identity.** The layout gets the table; translated code and the interpreter
   translate every access through it (per access first, as the measured probe did, without its mask);
   the table filled with the identity (delta 0) and the null frame. The x86 corpus, the cork suites and
   the stand at 32 and 64 bits pass unchanged. A test maps a frame elsewhere and reads it back through
   translated code and the interpreter alike.
2. **cork: one lookup per value.** A group's check loads its window's frame delta, a loop's window
   test its stream's, the region's entry the stack's and the fixed addresses' frames'; groups for
   reads too. What is left looks the table up per access: a pointer just loaded or moved. Gate:
   `emit/frames.itest.js`, the frames in a seeded order. Measured (`run-count.mjs`, qemu 8.2.2,
   node 22, x86-64, 2026-12-01): 1.55 the instructions of the tree without the table, geomean of
   vm, vcall, fmath, str, tree, crc, sort, switch at 32 and 64 bits; vm 2.12 and 1.75, sort 1.27.
   The lower bound measured earlier (one delta added, no lookup) is not reachable: a pointer whose
   value changes every step (a bytecode pointer, a vtable) needs its lookup.
3. **core: the host through the table.** `accessors.js` translates; `window` and `shared` say where
   a range is not one run; the frame allocator in the memory layer: a commit takes frames, a release
   gives them back, the table written by the allocator alone.
4. **core: real mapping.** Commits get frames from the allocator, not their own address; the memory's
   `maximum` is the RAM; the validator of the one-machine plan at zero for the guest memory.
5. **The page file.** A frame the allocator wants back goes to Cellar's `evict`; its virtual pages
   INACCESSIBLE; a fault on one `restore`s it into any free frame and rewrites its table entry.

## Open

- A page-granular table (4 KiB, Windows's commit) in the page flags' word: a sparse commit in a
  large reservation takes a page, not a frame, and a checked access gets its delta with its flags.
- An evicted frame read by an untested read: it reads whatever its entry maps (the null frame's
  zeros) instead of faulting; the page file needs the read to fault or the frame to stay mapped.
- Read folding (`wrappedFirst`, `boundedRead`) is off under the table: a folded read reaches no
  check of its own.
- Whether `memory.shared` consumers (the graphics worker's GL lends, the sound worklet) can take a
  list of runs, or the allocator must promise adjacency for what they lend.
- The far table's 64-bit layouts (wide window, far chunks) folded in at step 1 or after.
