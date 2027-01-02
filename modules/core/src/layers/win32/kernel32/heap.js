/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The kernel32 memory surface: the heap and the virtual allocator.
 *
 * The bookkeeping lives here, on the host side, and never in guest memory. A
 * program that overruns a buffer overwrites its own neighbour -- which is what
 * would happen on Windows -- instead of rewriting a block header and taking the
 * allocator down with it; and a corrupted heap is the kind of failure that is
 * discovered a million instructions after its cause.
 *
 * Where the arena comes from is not this file's decision: the caller hands over
 * a byte range out of the address space the memory layer already accounts for.
 * Inventing an address here would put memory on the map that nothing else knows
 * about.
 */

import { createHeapReserve } from './heap-reserve.js';
import { NumberQueue } from '../../../system/number-queue.js';
import { countOf, pointerArg, sizeOf, wholeAddress } from '../common/pointers.js';
import { createGlobalMemory, MOVEABLE_USER_FLAGS } from './moveable.js';
import { IMAGE_ALLOCATION_PROTECT, imageLayout } from './image-protection.js';
import { askChild } from './cross-process.js';
import { PROCESS_QUERY_INFORMATION, PROCESS_VM_OPERATION } from './process-target.js';
import { guestEntry } from '../msvcrt/guest-code.js';
import * as inGuest from './inguest.js';
import { COMPILED } from './inguest.calls.js';
import {
    CONTROL, GUEST_HEAP, beforeLong, globalAllocCode, globalFreeCode, heapAllocCode,
    heapFreeCode, heapReAllocCode, heapSizeCode, zeroedTo,
} from './guest-heap.js';
import { CALL, countedCall } from './heap-handed.js';
import {
    beforeLong as longAfter, bindLong, globalAllocLongCode, globalFreeLongCode, heapAllocLongCode,
    heapFreeLongCode, heapReAllocLongCode, heapSizeLongCode,
} from './guest-heap-long.js';
import { createPageRuns, firstEndingAfter } from './page-runs.js';
import { PageRun, createPageRun } from './process-memory.js';
import { copyOnWrite, imageWriteCopy, protectionWithin, writtenCopy } from './view-rights.js';
import { shapeOf } from '../../../system/signature.js';

/** Flags the guest passes; the rest of HeapAlloc's flags do not change behaviour here. */
const HEAP_ZERO_MEMORY = 0x00000008;

const HEAP_REALLOC_IN_PLACE_ONLY = 0x00000010;

/**
 * A fixed heap - one HeapCreate gave a maximum size - as Windows keeps it: a
 * block may not reach the virtual-memory threshold (HeapAlloc's documented
 * 0x7FFF8 at 32 bits, slightly under a megabyte at 64), each block takes a
 * header, and the heap's own records take a part of its maximum. Its handle
 * is aligned on 64 KiB, as every heap's is.
 */
const FIXED_HEAP = Symbol('fixed heap');
const FIXED_HEAP_HANDLE = 0x40;
const FIXED_HEAP_ALIGNMENT = 0x10000;
const FIXED_HEAP_OVERHEAD = 0x600;
const FIXED_HEAP_LARGEST = 0x7fff8;
/**
 * A block this large or larger takes whole 64 KiB frames of its own, as Windows gives a
 * growable heap's block past its virtual-memory threshold (0x7F000) a VirtualAlloc of
 * its own: it shares no frame with a neighbour, so a space backs it as one run of the
 * RAM (`back`) and a host's view of it is the memory itself.
 */
const OWN_FRAMES_FROM = 0x7f000;
const FIXED_HEAP_LARGEST_64 = 0xfff00;
const BLOCK_HEADER = 8;

const MEM_COMMIT = 0x00001000;
const MEM_RESERVE = 0x00002000;
const MEM_DECOMMIT = 0x00004000;
const MEM_RELEASE = 0x00008000;
const MEM_RESET = 0x00080000;
const MEM_WRITE_WATCH = 0x00200000;
/**
 * VirtualAlloc2's placeholders: a reservation made to be replaced by an
 * allocation of exactly its span (MEM_REPLACE_PLACEHOLDER), and VirtualFree's
 * ways back - an allocation that replaced one freed back to it, or a
 * placeholder split (MEM_PRESERVE_PLACEHOLDER), and neighbours joined
 * (MEM_COALESCE_PLACEHOLDERS).
 */
const MEM_REPLACE_PLACEHOLDER = 0x00004000;
const MEM_RESERVE_PLACEHOLDER = 0x00040000;
const MEM_COALESCE_PLACEHOLDERS = 0x1;
const MEM_PRESERVE_PLACEHOLDER = 0x2;
/** GetWriteWatch's one flag: start the watch over once the pages are told. */
const WRITE_WATCH_FLAG_RESET = 0x1;

/**
 * Every VirtualAlloc type bit accepted. MEM_TOP_DOWN asks for the highest
 * address that fits, a hint whose absence nothing observes; MEM_WRITE_WATCH
 * makes a reservation GetWriteWatch answers for. MEM_RESET_UNDO, MEM_PHYSICAL
 * and MEM_LARGE_PAGES promise what this arena cannot, and fall outside.
 */
const ALLOCATION_TYPES = MEM_COMMIT | MEM_RESERVE | MEM_RESET | 0x00100000 | MEM_WRITE_WATCH;

/** What HeapSize returns when it cannot answer: (SIZE_T)-1. */
const INVALID_SIZE = 0xffffffff;

/**
 * Every block starts on an 8-byte boundary, which is what malloc guarantees
 * at 32 bits; a 64-bit process's on 16 (`ALIGNMENT_64`), Windows x64's
 * MEMORY_ALLOCATION_ALIGNMENT, which code built for it takes for granted --
 * an SSE store of a jmp_buf's XMM registers (`movdqa`) at the start of a
 * block faults on one eight bytes off.
 */
const ALIGNMENT = 8;
export const ALIGNMENT_64 = 16;

const PAGE_SIZE = 4096;

/**
 * Where a VirtualAlloc reservation may begin.
 *
 * Windows places every reservation on a 64 KiB boundary and says so through
 * GetSystemInfo, and allocators built on VirtualAlloc take it at its word: a
 * common design keeps no back-pointer in a block header at all, storing only
 * the top sixteen bits of the segment it came from and recovering the segment
 * by shifting them back. Handing out a page-aligned base breaks that
 * arithmetic -- the recovered "segment" lands in the middle of some earlier
 * allocation, and the header read from it is whatever data was there.
 */
const ALLOCATION_GRANULARITY = 64 * 1024;

/** A frame of the guest's space, what the RAM backs and is given back by (`roadmap/mmu.md`). */
const FRAME = 64 * 1024;

/**
 * Whole frames a heap's freed blocks leave that stay backed for its next blocks, at the
 * least, and the share of what the arena has handed out they may grow to: a program freeing
 * and allocating the same sizes through a level load otherwise had their frames unmapped and
 * mapped again, the space's layout moved each time. A kept frame is zeroed when a block takes
 * it, as a frame committed again reads (`roadmap/decisions.md` A301).
 */
const KEPT_FRAMES_LEAST = 256;
const KEPT_SHARE = 64;
/**
 * How long a kept frame waits for a heap's next block before it is given back, and how many go at
 * one rest of the program's: a program between its scenes keeps none (A301).
 */
const KEPT_FOR_MS = 10_000;
const GIVEN_AT_A_REST = 4;
/** Kept frames past the bound looked at at a free, beside as many as it freed. */
const LOOKED_AT = 8;

/** HeapCreate's option that leaves a heap unserialised. */
const HEAP_NO_SERIALIZE = 0x00000001;

/** The HEAP_INFORMATION_CLASS values, and the one compatibility value there is. */
const HEAP_COMPATIBILITY_INFORMATION = 0;
const HEAP_ENABLE_TERMINATION_ON_CORRUPTION = 1;
const LOW_FRAGMENTATION_HEAP = 2;

const PROCESS_HEAP_REGION = 0x1;
const PROCESS_HEAP_ENTRY_BUSY = 0x4;
const PROCESS_HEAP_ENTRY_MOVEABLE = 0x10;

/** Codes this surface reports. */
const ERROR_SUCCESS = 0;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_INVALID_HANDLE = 6;
const ERROR_ACCESS_DENIED = 5;
const ERROR_GEN_FAILURE = 31;
const ERROR_INSUFFICIENT_BUFFER = 122;
const ERROR_NOACCESS = 998;
/** What VirtualAlloc reports for an address outside anything it reserved. */
const ERROR_INVALID_ADDRESS = 487;
/** ReclaimVirtualMemory: reclaimed, but the contents were let go of meanwhile. */
const ERROR_BUSY = 170;
const ERROR_NO_MORE_ITEMS = 259;
const ERROR_NOT_ENOUGH_MEMORY = 8;
/** A commit the machine has no memory for. */
const ERROR_COMMITMENT_LIMIT = 1455;

/** The pseudo-handle for the running process, the one process the Ex forms reach. */
const CURRENT_PROCESS = 0xffffffff;

/**
 * The one page protection this build offers.
 *
 * Nothing here enforces page permissions -- guest memory is one buffer the
 * engine reads and writes freely -- so every page is readable, writable and
 * executable. VirtualProtect and VirtualQuery both report that rather than
 * echoing back whatever a caller asked for, because a caller that saves the old
 * protection and restores it must get something true both times.
 */
const PAGE_NOACCESS = 0x01;
const PAGE_GUARD = 0x100;
/** A guard page's touch, which VirtualLock answers as its error. */
const STATUS_GUARD_PAGE_VIOLATION = 0x80000001;
const PAGE_EXECUTE_READWRITE = 0x40;
/** A page's base protections, of which a protection names exactly one. */
const PAGE_BASES = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80];
/** PAGE_WRITECOPY and PAGE_EXECUTE_WRITECOPY: a mapped file's, never private memory's. */
const PAGE_WRITECOPIES = [0x08, 0x80];
/** The modifiers a base protection may carry: PAGE_GUARD, PAGE_NOCACHE, PAGE_WRITECOMBINE. */
const PAGE_MODIFIERS = 0x100 | 0x200 | 0x400;

/**
 * Whether a protection is one Windows takes for an image's pages: one base
 * protection, copy-on-write included, with at most the modifiers.
 *
 * @param {number} protection
 */
const imageProtection = protection=>{
    const base = protection & 0xff;
    return (protection & ~(0xff | PAGE_MODIFIERS)) === 0 && PAGE_BASES.includes(base)
        && (base !== PAGE_NOACCESS || (protection & PAGE_MODIFIERS) === 0);
};

/**
 * Whether a protection is one Windows takes for private memory: one base
 * protection, not a copy-on-write one, and at most the modifiers; NOACCESS
 * with none of them.
 *
 * @param {number} protection
 */
const privateProtection = protection=>{
    const base = protection & 0xff;
    return (protection & ~(0xff | PAGE_MODIFIERS)) === 0 && PAGE_BASES.includes(base)
        && !PAGE_WRITECOPIES.includes(base)
        && (base !== PAGE_NOACCESS || (protection & PAGE_MODIFIERS) === 0);
};
/** What the pages of COM's method tables are (`TABLES`). */
const PAGE_READWRITE = 0x04;

/** VirtualQuery's State and Type, beside the MEM_COMMIT already declared above. */
const MEM_FREE = 0x10000;
const MEM_PRIVATE = 0x20000;
/**
 * VirtualQuery's Type for a mapped executable image. The CRT's SEH handler
 * (_ValidateEH3RN) asks VirtualQuery about a frame's scope table and trusts it
 * only inside an image, whose headers it then reads from AllocationBase.
 */
const MEM_IMAGE = 0x1000000;
/** A view of a section (MapViewOfFile), as VirtualQuery types it. */
const MEM_MAPPED = 0x40000;
const PAGE_READONLY_VIEW = 0x02;
const PAGE_READWRITE_VIEW = 0x04;
/** What an image's view is mapped with: its pages are copies once written. */
const PAGE_EXECUTE_WRITECOPY = 0x80;

/**
 * `lpMaximumApplicationAddress`: where 32-bit user address space ends. A free
 * gap that nothing maps above runs to here, not to `0xffffffff` -- the top
 * 64 KiB before the 2 GiB boundary is reserved and never handed out.
 */
const USER_ADDRESS_SPACE_TOP = 0x7fff0000;

/**
 * Where a process's user address space ends: 2 GiB less 64 KiB, or past an arena
 * that reaches further -- a large-address-aware program's on 64-bit Windows, 4 GiB
 * less 64 KiB -- the 64 KiB past the arena's end.
 *
 * @param {{ base: number, size: number }} arena
 */
const userSpaceTop = arena=>Math.max(USER_ADDRESS_SPACE_TOP,
    arena.base + arena.size + 0x10000);

/**
 * MEMORY_BASIC_INFORMATION as a process of either width compiled it. Seven
 * fields, and the order matters more than the size: a caller reads State to
 * decide whether the address is usable at all. At 64 bits the two addresses
 * and RegionSize are eight bytes, a WORD PartitionId follows AllocationProtect,
 * and the whole is 48: answered in the 28 bytes of the 32-bit form, a 64-bit
 * program read RegionSize where State was.
 *
 * @param {number} [pointerSize]  4 or 8.
 */
export function memoryBasicInformation(pointerSize = 4){
    return pointerSize === 8
        ? { BaseAddress: 0, AllocationBase: 8, AllocationProtect: 16, RegionSize: 24,
            State: 32, Protect: 36, Type: 40, SIZE: 48 }
        : { BaseAddress: 0, AllocationBase: 4, AllocationProtect: 8, RegionSize: 12,
            State: 16, Protect: 20, Type: 24, SIZE: 28 };
}

/** The key the placeholders' other side, a section's views, is carried under in the table. */
export const PLACEHOLDERS = Symbol('placeholders');
/** MEM_EXTENDED_PARAMETER's types VirtualAlloc2 takes: where, and which NUMA node. */
const MEM_EXTENDED_PARAMETER = Object.freeze({ SIZE: 16, ADDRESS_REQUIREMENTS: 1,
    NUMA_NODE: 2 });

const ERROR_BAD_LENGTH = 24;
const MEMORYSTATUSEX_SIZE = 64;

/** Marks the blocks VirtualAlloc handed out, so HeapFree cannot reach them. */
const VIRTUAL = Symbol('virtual');

/**
 * Marks the pages COM's method tables are laid out on: writable data, as a
 * system DLL's are, and no heap's (ddraw1 test_vtbl_protection).
 */
export const TABLES = Symbol('tables');

/**
 * Marks the threads' stacks the kernel's pool had no room for, taken from the
 * arena as VirtualAlloc's address space is (`lendStacks`).
 */
export const STACKS = Symbol('thread stacks');

/**
 * Marks the engine's own guest code where its span had no room for it, which runs: what lies in
 * the heap beside it is data.
 */
export const CODE = Symbol('guest code');

/**
 * The heap's user values and the global family's handle table, for the
 * libraries that stand on them: ntdll's RtlGetUserInfoHeap family, and a
 * memory stream over an HGLOBAL. Carried under a symbol, so no export is made
 * of them.
 */
export const HEAP_USER_INFO = Symbol('heap user info');
export const GLOBAL_MEMORY = Symbol('global memory');
/** System libraries already have the bytes to request and need no guest argument list. */
export const PROCESS_ALLOCATE = Symbol('process heap allocation');
/**
 * VirtualQuery's state and protection of a page, and where the run of pages
 * answered alike ends, for the calls that ask the same question of the same
 * pages - IsBadWritePtr, a copy between processes - without a buffer in the
 * guest. Carried under a symbol, so no export is made of it.
 */
export const PAGE_STATE = Symbol('page state');
/**
 * The guard pages of the reservations, for the exception dispatch: `touch`
 * takes a committed page's PAGE_GUARD away, as the processor's first touch of
 * it does on Windows, and says whether it had one; `commitGuard` commits a
 * page of a reservation PAGE_READWRITE | PAGE_GUARD, where a stack grows its
 * next guard page.
 */
export const GUARD_PAGES = Symbol('guard pages');
/**
 * Told by the loader that an image was mapped and bound at a base: its
 * copy-on-write pages are watched from then on, so the first write to one
 * makes it the process's own, read-write, as on Windows (`decisions.md` A248).
 */
export const IMAGE_MAPPED = Symbol('image mapped');
/** What lies at an address, as VirtualQuery answers, for a watch of faults (`faultWatch`). */
export const REGION = Symbol('region');
/**
 * @param {null} _out @param {number} base @param {number} allocation @param {number} _initial
 * @param {number} size @param {number} state @param {number} protect @param {number} type
 */
const regionTold = (_out, base, allocation, _initial, size, state, protect, type)=>
    // cold: a diagnostic's
    ({ base, allocation, size, state, protect, type });
/**
 * NtFreeVirtualMemory's MEM_RELEASE of whole pages inside one allocation:
 * the pages go and what is left either side is an allocation of its own,
 * as Windows splits it. Answers 1, or 0 with the last error set.
 */
export const RELEASE_PART = Symbol('release part');

/** @param {number} value @param {number} to */
const roundUp = (value, to)=>Math.ceil(value / to) * to;

/** The start of the `to`-byte unit `value` lies in, a 64-bit address whole. @param {number} value @param {number} to */
const roundDown = (value, to)=>value - value % to;

/**
 * A new reservation this large goes past the arena's split (past a 64-bit space's
 * heap, from 4 GiB) where the arena has one, whether or not there is room below: the
 * part below is what every heap, stack and frame comes out of, and a 64-bit Unity
 * player's dozen reservations of 512 MiB filled it with space it never used.
 */
const FAR_FIRST = 256 * 2 ** 20;

/**
 * Where `value` is in an ascending list, or where it would go.
 *
 * @param {number[]} list @param {number} value
 */
const sortedIndex = (list, value)=>{
    let low = 0;
    let high = list.length;
    while (low < high)
    {
        const middle = (low + high) >>> 1;
        if (list[middle] < value)
        {
            low = middle + 1;
        }
        else
        {
            high = middle;
        }
    }
    return low;
};

/**
 * @typedef {Object} HeapBlock
 * @property {number} address
 * @property {number} size       What the guest asked for; what HeapSize reports.
 * @property {number} capacity   What was actually taken from the arena.
 * @property {any} owner         The heap handle, or the VirtualAlloc marker.
 * @property {boolean} fresh
 *     Whether every byte of it comes from arena the allocator had never handed
 *     out before. Guest memory begins zero and only the guest writes into it,
 *     so fresh memory reads as zeroes already; recycled memory holds whatever
 *     its previous owner left, and a caller promising zeroes has to clear it.
 * @property {number} [recycledTo]  Where the part of it this process handed out
 *     before ends: below, what an earlier block of its own left.
 * @property {{ from: number, to: number }[]} [stale]  What of it a gone process
 *     left its bytes in (`dirtyTo`), not cleaned when it was placed: a
 *     reservation's share, cleared as it is committed rather than at once.
 * @property {FreeSpan | null} gap  The free span that ends where it begins.
 * @property {number} placing  Which of all the blocks placed it is: two at one address, one
 *     after the other, differ by it, where the record may be the same.
 */

/**
 * @typedef {Object} FreeSpan
 * @property {number} base
 * @property {number} size
 * @property {number} bin   Which size class holds it.
 * @property {number} at    Its index in that class, so it can be removed without a search.
 * @property {number} part  0 below the arena's `split`, 1 past it.
 */

/**
 * The size classes free spans are kept in.
 *
 * Class zero holds what is too small to hand out at all -- the slivers a
 * coarser alignment leaves in front of a block, kept only so they can
 * coalesce. Then one class per multiple of eight up to a kilobyte, which is
 * where nearly every allocation a program makes lands, so a request of that
 * size is answered from spans of exactly its class. Above that, one class
 * per power of two.
 */
const SMALL_CLASSES = 128;
const SMALL_LIMIT = SMALL_CLASSES * ALIGNMENT;
const BINS = SMALL_CLASSES + 32;

/** The power of two at or below `size`, past 4 GiB too (a 64-bit space's spans). @param {number} size */
const log2Floor = size=>(size < 2 ** 32 ? 31 - Math.clz32(size) : Math.floor(Math.log2(size)));

/** @param {number} size */
const binOf = size=>(size < SMALL_LIMIT
    ? size >>> 3
    : SMALL_CLASSES + log2Floor(size) - log2Floor(SMALL_LIMIT));

/** @typedef {{ alignment?: number, owner?: any, reserving?: boolean, past?: boolean,
 *     whole?: boolean, lowest?: boolean }} Asked  of a block, past its bytes */
/** @type {Asked} */
const NOTHING_SAID = Object.freeze({});

/** The class from which a span is taken lowest first (`fit`): spans of 256 MiB and more. */
const LOWEST_FROM_BIN = binOf(2 ** 28);

/** Where an arena page no reservation holds ends its blocks before it, and begins those after. */
const gapBefore = (/** @type {HeapBlock | null} */ block, /** @type {number} */ arenaBase)=>
    (block ? block.address + block.capacity : arenaBase);

/**
 * Where the free run an arena page begins ends, 0 where the page is not wholly free: what
 * VirtualQuery answers for one no reservation holds, read off the blocks on either side.
 *
 * @param {ReturnType<typeof createHeapAllocator>} allocator
 * @param {number} page @param {number} arenaBase @param {number} arenaEnd
 */
export function freeRunEnd(allocator, page, arenaBase, arenaEnd){
    const gapEnd = allocator.blockAbove(page)?.address ?? arenaEnd;
    return gapBefore(allocator.blockAtOrBefore(page), arenaBase) <= page
        && gapEnd >= page + PAGE_SIZE ? roundDown(gapEnd, PAGE_SIZE) : 0;
}

/**
 * Where the heap's own blocks from a page on end: at the next page that is a reservation's or
 * wholly free, told no further than `until`.
 *
 * @param {ReturnType<typeof createHeapAllocator>} allocator
 * @param {number} page @param {number} arenaBase @param {number} arenaEnd
 * @param {(block: HeapBlock) => boolean} isReservation @param {number} [until]
 */
export function heapRunEnd(allocator, page, arenaBase, arenaEnd, isReservation, until = Infinity){
    let gapStart = gapBefore(allocator.blockAtOrBefore(page), arenaBase);
    for (let block = allocator.blockAbove(page); block !== null; block = allocator.nextBlock())
    {
        const first = roundUp(gapStart, PAGE_SIZE);
        if (first > page && first + PAGE_SIZE <= block.address)
        {
            return first;
        }
        if (isReservation(block))
        {
            return block.address;
        }
        gapStart = block.address + block.capacity;
        if (gapStart >= until)
        {
            return until;
        }
    }
    const first = roundUp(gapStart, PAGE_SIZE);
    return first > page && first + PAGE_SIZE <= arenaEnd ? first : arenaEnd;
}

/** The blocks of a run of the address index (`createAddressIndex`) before it is split. */
const ADDRESS_RUN = 64;

/**
 * Blocks in address order, kept as sorted runs: placing or freeing one moves
 * the blocks of its run alone, and the block at or below an address is two
 * binary searches away.
 */
export function createAddressIndex(){
    /** @type {HeapBlock[][]} */
    const runs = [];
    /** The last run whose first block starts at or below `address`, or -1. @param {number} address */
    const runOf = address=>{
        let low = 0;
        let high = runs.length;
        while (low < high)
        {
            const mid = (low + high) >>> 1;
            if (runs[mid][0].address <= address)
            {
                low = mid + 1;
            }
            else
            {
                high = mid;
            }
        }
        return low - 1;
    };
    /** The first block of `run` starting above `address`. @param {HeapBlock[]} run @param {number} address */
    const after = (run, address)=>{
        let low = 0;
        let high = run.length;
        while (low < high)
        {
            const mid = (low + high) >>> 1;
            if (run[mid].address <= address)
            {
                low = mid + 1;
            }
            else
            {
                high = mid;
            }
        }
        return low;
    };
    /** Where the walk `above` began stands (`next`). */
    let lastRun = 0;
    let lastIndex = 0;
    const index = {
        /** @param {HeapBlock} block */
        insert(block){
            if (runs.length === 0)
            {
                runs.push([block]);
                return;
            }
            const at = Math.max(runOf(block.address), 0);
            const run = runs[at];
            // Moved by hand here and in `remove`: a splice answers an array each time.
            let to = run.length;
            for (const place = after(run, block.address); to > place; to--)
            {
                run[to] = run[to - 1];
            }
            run[to] = block;
            if (run.length > ADDRESS_RUN * 2)
            {
                runs.splice(at + 1, 0, run.splice(ADDRESS_RUN));
            }
        },
        /** @param {number} address */
        remove(address){
            const at = runOf(address);
            if (at < 0)
            {
                return;
            }
            const run = runs[at];
            const held = after(run, address) - 1;
            if (held >= 0 && run[held].address === address)
            {
                for (let to = held + 1; to < run.length; to++)
                {
                    run[to - 1] = run[to];
                }
                run.pop();
                if (run.length === 0)
                {
                    runs.splice(at, 1);
                }
            }
        },
        /** @param {number} address @returns {HeapBlock | undefined} */
        atOrBefore(address){
            const at = runOf(address);
            if (at < 0)
            {
                return undefined;
            }
            const run = runs[at];
            return run[after(run, address) - 1];
        },
        /** The first block starting above `address`, from which `next` goes on.
         * @param {number} address @returns {HeapBlock | undefined} */
        above(address){
            lastRun = Math.max(runOf(address), 0);
            lastIndex = runs.length === 0 ? 0 : after(runs[lastRun], address);
            return index.here();
        },
        /** The block after the one last answered, with none placed or freed between: walked by
         * place, as an iterator a walk was garbage. @returns {HeapBlock | undefined} */
        next(){
            lastIndex++;
            return index.here();
        },
        /** The block at the walk's place, a run's end being the next one's start.
         * @returns {HeapBlock | undefined} */
        here(){
            if (lastIndex >= (runs[lastRun]?.length ?? 0))
            {
                lastRun++;
                lastIndex = 0;
            }
            return runs[lastRun]?.[lastIndex];
        },
    };
    return index;
}

/** Why a block no arena could hold is refused: nothing that comes back makes room for it. */
const LARGER = 'larger than the arena';

/**
 * An allocator over one byte range.
 *
 * Free space is kept in size classes -- a stack of spans per class, taken
 * last in first out -- and coalesced through the live blocks, which are kept
 * in address order: a free span is the gap before a block and is held by it
 * (`gap`), so a block freed between two free neighbours becomes one span with
 * them and a later request the size of all three still fits. Every step is a
 * search by halves or a push: a free list walked in address order cost a walk
 * over every span per call, and a program that had loaded a level had
 * thousands, which made an allocation of sixteen bytes the most expensive
 * thing it did.
 *
 * Deterministic: the same sequence of requests yields the same addresses,
 * which is what makes a heap bug reproducible.
 *
 * @param {{ base: number, size: number, alignment?: number,
 *     back?: (from: number, to: number, caller?: string) => boolean,
 *     unback?: (from: number, to: number, caller?: string) => void,
 *     isRead?: (from: number, to: number) => boolean,
 *     returning?: () => boolean, dirtyTo?: number,
 *     clean?: (address: number, length: number) => boolean, split?: number,
 *     keep?: number, now?: () => number, run?: import('../../../system/keyed-rows.js').Run }} arena
 *        Memory nothing has
 *        written yet, and where every block starts and how its size is rounded:
 *        ALIGNMENT, or ALIGNMENT_64 in a 64-bit process. The base is on it. `back`
 *        makes the guest's memory hold a block before it is handed out, false where it
 *        cannot: the block is then refused as one nothing fits.
 *        `isRead`: whether another thread reads a frame still, so that `unback` would wait for it:
 *        a free does not, and has the frame given back by a later one.
 *        A reservation (`reserving`) is not held, only its commits are. `unback` gives
 *        back what holds the 64 KiB frames a freed block leaves wholly free.
 *        `dirtyTo`: where the bytes a gone process left end, when the memory is one it
 *        handed on (`CorkHostConfig.reused`): below it arena this process never handed
 *        out is not zero. `clean` zeroes such a part of a block handed to the program
 *        as it is placed, so it reads as fresh arena does -- only what the program is
 *        handed costs a write, where zeroing the gone process's whole reach made every
 *        page of it resident at the start -- and answers false where it cannot yet
 *        (the memory not made): the block is then not fresh, and zeroed by whoever
 *        promises zeroes. A reservation's part is left for its commits.
 *        `returning`: asked before a block is refused, it waits for blocks let go of and not back
 *        yet, and says whether any came: the block is then looked for again.
 *        `split`: where a 64-bit space's heap ends, its reservations past 4 GiB beyond.
 *        No free span crosses it, and a block goes past it only where asked (`allocate`'s
 *        `past`): a block the host reads by a dword stays below.
 *        `keep`: whole frames a heap's freed blocks leave kept backed for its next blocks
 *        (`KEPT_FRAMES_LEAST`, or a `KEPT_SHARE`th of what is handed out where more); a
 *        block of frames of its own placed on them has them zeroed by `clean`.
 *        `now`: milliseconds, what a kept frame's wait is told by.
 */
export function createHeapAllocator({ base, size, alignment: least = ALIGNMENT, back, unback,
    isRead = ()=>false,
    returning = ()=>false, dirtyTo = base, clean, split = base + size,
    keep = KEPT_FRAMES_LEAST, run, now = ()=>performance.now() })
{
    /** The size classes below the split and past it. @type {FreeSpan[][][]} */
    const parts = [0, 1].map(()=>Array.from({ length: BINS }, ()=>[]));
    // The live blocks by address, for the block an interior address falls in:
    // VirtualAlloc's commit, VirtualQuery, VirtualProtect and VirtualFree each
    // ask, and a walk over every block cost 50 to 100 microseconds a call in a
    // title with thousands of reservations. In
    // runs of at most twice ADDRESS_RUN blocks: one sorted array moved every
    // block above the one placed or freed, and a title with a quarter of a
    // million live blocks spent half its engine thread in those moves.
    const byAddress = createAddressIndex();
    /** The live block that starts at an address. @param {number} address */
    const blockAt = address=>{
        const block = byAddress.atOrBefore(address);
        return block !== undefined && block.address === address ? block : null;
    };
    const arenaEnd = base + size;
    /** The free span before the split and the one before the arena's end, no block's gap.
     * @type {FreeSpan | null} */
    let gapAtSplit = null;
    /** @type {FreeSpan | null} */
    let gapAtEnd = null;
    /** Puts a span, or none, where the one that ends at `end` is held.
     * @param {number} end @param {FreeSpan | null} span */
    const holdGap = (end, span)=>{
        if (end === arenaEnd)
        {
            gapAtEnd = span;
        }
        else if (end === split)
        {
            gapAtSplit = span;
        }
        else
        {
            /** @type {HeapBlock} */ (blockAt(end)).gap = span;
        }
    };
    /** The free span that begins at an address, or null. @param {number} address */
    const gapFrom = address=>{
        const next = byAddress.above(address - 1);
        const gap = address < split && (next === undefined || next.address >= split)
            ? split === arenaEnd ? gapAtEnd : gapAtSplit
            : next === undefined ? gapAtEnd : next.gap;
        return gap !== null && gap.base === address ? gap : null;
    };
    /** Records of blocks and spans that are gone, for the next, so that a program's calls make
     * none: a block freed is its caller's to read until another is placed. @type {HeapBlock[]} */
    const spareBlocks = [];
    /** @type {FreeSpan[]} */
    const spareSpans = [];
    /** A record for a block, in no place yet. @returns {HeapBlock} */
    const blankBlock = ()=>spareBlocks.pop() ?? { address: 0, size: 0, capacity: 0, owner: null,
        fresh: false, recycledTo: 0, stale: undefined, gap: null, placing: 0 };
    /** What a gone process left in a block now divided, to the half it lies in.
     * @param {HeapBlock} block @param {HeapBlock} rest  its second half */
    const divideStale = (block, rest)=>{
        const at = rest.address;
        /** @type {{ from: number, to: number }[]} */
        const before = [];
        /** @type {{ from: number, to: number }[]} */
        const after = [];
        for (const { from, to } of block.stale ?? [])
        {
            if (from < at)
            {
                before.push({ from, to: Math.min(to, at) });
            }
            if (to > at)
            {
                after.push({ from: Math.max(from, at), to });
            }
        }
        block.stale = before;
        rest.stale = after;
    };
    /**
     * A block placed where a span was: what it holds is told by `settle`, before its place in
     * the arena is free no more.
     *
     * @param {number} address @param {number} bytes @param {number} capacity
     * @param {any} owner @param {boolean} reserving
     */
    const putBlock = (address, bytes, capacity, owner, reserving)=>{
        const block = blankBlock();
        block.address = address;
        block.size = bytes;
        block.capacity = capacity;
        block.owner = owner;
        block.placing = ++placings;
        settle(block, address, address + capacity, reserving);
        byAddress.insert(block);
        liveBlocks++;
    };
    let liveBlocks = 0;
    let placings = 0;
    /**
     * The first address in the arena that has never been inside a block.
     *
     * Above it the arena is untouched, and untouched arena is zero: nothing but
     * the guest writes there, and the guest can only write where it was given
     * memory. That is what lets a caller who has to hand over zeroes skip the
     * memset -- the cost real Windows never pays either, because there a
     * committed page is a promise the first touch collects on.
     */
    let handedTo = base;
    /**
     * Allocations refused, by why, and the last one: a program that fails on a
     * NULL (`malloc failure`) is told no for one of these, and the report says which.
     */
    const refused = { count: 0, byReason: /** @type {Record<string, number>} */ ({}),
        last: /** @type {{ why: string, bytes: number, at: number } | null} */ (null) };
    /** @param {string} why @param {number} bytes @param {number} [at] @returns {0} */
    const refuse = (why, bytes, at = 0)=>{
        refused.count++;
        refused.byReason[why] = (refused.byReason[why] ?? 0) + 1;
        refused.last = { why, bytes, at };
        return 0;
    };
    /** Below this, arena never handed out here holds a gone process's bytes (`dirtyTo`). */
    const inheritedTo = Math.min(Math.max(dirtyTo, base), base + size);
    /**
     * The arena still holding a gone process's bytes, in address order: not
     * all of it below `handedTo` was handed out here -- padding a block's
     * alignment skipped, a reservation never committed -- and a block placed
     * there later reads what a block of fresh arena reads, zeroes, once cleaned.
     *
     * @type {{ from: number, to: number }[]}
     */
    const uncleaned = inheritedTo > base ? [{ from: base, to: inheritedTo }] : [];
    /**
     * The uncleaned ranges inside [start, end), and where the first of them
     * meeting it is in `uncleaned`.
     *
     * @param {number} start @param {number} end
     */
    const staleIn = (start, end)=>{
        let low = 0;
        let high = uncleaned.length;
        while (low < high)
        {
            const middle = (low + high) >>> 1;
            if (uncleaned[middle].to <= start)
            {
                low = middle + 1;
            }
            else
            {
                high = middle;
            }
        }
        /** @type {{ from: number, to: number }[]} */
        const inside = [];
        for (let at = low; at < uncleaned.length && uncleaned[at].from < end; at++)
        {
            inside.push({ from: Math.max(start, uncleaned[at].from),
                to: Math.min(end, uncleaned[at].to) });
        }
        return { at: low, inside };
    };
    /**
     * Says in a block placed at [start, end) what it holds before it is written: its own
     * recycled part below `recycledTo`, zeroes past it but where a gone process
     * left its bytes (`stale`) -- cleaned now for a block the program reads at
     * once, and from then on arena as fresh as any.
     *
     * @param {HeapBlock} block  told so @param {number} start @param {number} end
     * @param {boolean} reserving
     */
    const settle = (block, start, end, reserving)=>{
        block.recycledTo = Math.min(end, Math.max(start, handedTo));
        block.fresh = start >= handedTo;
        block.stale = undefined;
        if (uncleaned.length > 0)
        {
            settleStale(block, start, end, reserving);
        }
    };
    /** `settle` where a gone process left bytes somewhere: a road of its own, for its lists.
     * @param {HeapBlock} block @param {number} start @param {number} end
     * @param {boolean} reserving */
    const settleStale = (block, start, end, reserving)=>{
        const { at, inside } = staleIn(start, end);
        /** @type {{ from: number, to: number }[]} */
        const left = [];
        for (const range of inside)
        {
            if (reserving || !clean?.(range.from, range.to - range.from))
            {
                left.push(range);
            }
        }
        if (left.length < inside.length)
        {
            // What was cleaned is taken out of the list, what was not kept.
            const first = uncleaned[at];
            const last = uncleaned[at + inside.length - 1];
            /** @type {{ from: number, to: number }[]} */
            const kept = [];
            if (first.from < start)
            {
                kept.push({ from: first.from, to: start });
            }
            kept.push(...left);
            if (last.to > end)
            {
                kept.push({ from: end, to: last.to });
            }
            uncleaned.splice(at, inside.length, ...kept);
        }
        if (left.length > 0)
        {
            block.fresh = false;
            block.stale = left;
        }
    };
    /** What the free spans hold, kept as they change: a program asks every frame. */
    let freeBytes = 0;

    /** A free span whose end is the split's, the arena's or a live block's start.
     * @param {number} spanBase @param {number} spanSize */
    const insert = (spanBase, spanSize)=>{
        if (spanBase < split && spanBase + spanSize > split)
        {
            insert(spanBase, split - spanBase);
            insert(split, spanBase + spanSize - split);
            return;
        }
        const span = spareSpans.pop() ?? { base: 0, size: 0, bin: 0, at: 0, part: 0 };
        span.base = spanBase;
        span.size = spanSize;
        span.part = spanBase < split ? 0 : 1;
        span.bin = binOf(spanSize);
        const bin = parts[span.part][span.bin];
        span.at = bin.length;
        bin.push(span);
        holdGap(spanBase + spanSize, span);
        freeBytes += spanSize;
    };

    /** Takes a span out of its class; what is held where it ended is the caller's to say.
     * @param {FreeSpan} span */
    const remove = span=>{
        const bin = parts[span.part][span.bin];
        const last = /** @type {FreeSpan} */ (bin.pop());
        if (last !== span)
        {
            bin[span.at] = last;
            last.at = span.at;
        }
        freeBytes -= span.size;
        spareSpans.push(span);
    };

    /**
     * A block takes [start, end) of a free span; what is left on either side is free.
     *
     * @param {FreeSpan} span @param {number} start @param {number} end
     * @param {number} bytes @param {any} owner @param {boolean} reserving
     */
    const takeOf = (span, start, end, bytes, owner, reserving)=>{
        const spanBase = span.base;
        const spanEnd = spanBase + span.size;
        remove(span);
        holdGap(spanEnd, null);
        putBlock(start, bytes, end - start, owner, reserving);
        if (start > spanBase)
        {
            insert(spanBase, start - spanBase);
        }
        if (end < spanEnd)
        {
            insert(end, spanEnd - end);
        }
    };

    /**
     * A span at least `need` bytes long, or null.
     *
     * The smallest class that can hold it is looked at first, and the classes
     * above it in turn. A class above a kilobyte holds spans of more than one
     * size, so the class the request falls in is searched for one that fits;
     * every class above it fits without looking.
     *
     * @param {number} need @param {number} part  0 below the split, 1 past it
     * @returns {FreeSpan | null}
     */
    const fit = (need, part)=>{
        const bins = parts[part];
        let bin = binOf(need);
        if (need >= SMALL_LIMIT && bin < LOWEST_FROM_BIN)
        {
            const candidates = bins[bin];
            for (let i = candidates.length - 1; i >= 0; i--)
            {
                if (candidates[i].size >= need)
                {
                    return candidates[i];
                }
            }
            bin++;
        }
        for (; bin < LOWEST_FROM_BIN; bin++)
        {
            const candidates = bins[bin];
            if (candidates.length > 0)
            {
                return candidates[candidates.length - 1];
            }
        }
        // Of spans 256 MiB and more, which are few, the lowest of every class, as
        // Windows hands address space out from the bottom. A heap past 2 GiB is
        // two spans either side of the system's shared page, and on a 32-bit
        // Windows started with /3GB the one above it is the smaller, a class
        // below the one under it: taken by class, every block went past 2 GiB
        // while the lower span was empty, and the guest's memory, a power of two,
        // held the whole 4 GiB from the first.
        /** @type {FreeSpan | null} */
        let lowest = null;
        for (; bin < BINS; bin++)
        {
            for (let at = 0; at < bins[bin].length; at++)
            {
                const one = bins[bin][at];
                if (one.size >= need && (lowest === null || one.base < lowest.base))
                {
                    lowest = one;
                }
            }
        }
        return lowest;
    };

    /** The lowest span with room for `need` bytes on `alignment`, or null.
     * @param {number} need @param {number} alignment @param {number} part */
    const lowestFit = (need, alignment, part)=>{
        /** @type {FreeSpan | null} */
        let lowest = null;
        for (const bin of parts[part])
        {
            for (const one of bin)
            {
                if (roundUp(one.base, alignment) + need <= one.base + one.size
                    && (lowest === null || one.base < lowest.base))
                {
                    lowest = one;
                }
            }
        }
        return lowest;
    };

    // Heap handles are per process. Keep the report independent of their number. A heap's
    // block of frames of its own is told apart: what it is backed by is zeroed.
    /** @param {any} owner @param {boolean} [own] */
    const callerOf = (owner, own = false)=>typeof owner === 'symbol' ? owner.description
        : typeof owner !== 'number' ? 'arena' : own ? 'heap large' : 'heap';

    /** A heap's block: a heap handle's, or the guest heap's slabs and records. */
    const ofHeap = (/** @type {any} */ owner)=>typeof owner === 'number' || owner === GUEST_HEAP;
    /**
     * Whole free frames a heap's block left, still backed, the oldest first: the next block
     * of a heap placed on one uses it, any other has it given back first, so a view or a
     * reservation finds its frames as before. By number, the address over FRAME: 31 bits.
     */
    const kept = new NumberQueue(run);
    const reserve = createHeapReserve();
    /** Whole milliseconds, a kept frame's moment. */
    const moment = ()=>Math.floor(now());
    // Frames given back, neighbours together: one `unback` a run, not one a frame.
    let runFrom = 0;
    let runTo = 0;
    const giveRun = ()=>{
        if (runTo > runFrom)
        {
            /** @type {NonNullable<typeof unback>} */ (unback)(runFrom, runTo, 'heap');
        }
        runFrom = runTo = 0;
    };
    /** @param {number} frame */
    const giveFrame = frame=>{
        if (frame !== runTo)
        {
            giveRun();
            runFrom = frame;
        }
        runTo = frame + FRAME;
    };
    /**
     * Gives back the kept frames past `bound`, the oldest first, but the ones read still, which
     * go to the end: `most` looked at, as a program frees many while they are.
     *
     * @param {number} bound @param {number} [most]
     */
    const keepTo = (bound, most = Infinity)=>{
        for (let looks = Math.min(most, kept.size - bound); looks > 0; looks--)
        {
            const frame = kept.shift() * FRAME;
            if (!isRead(frame, frame + FRAME) || !kept.add(frame / FRAME, moment()))
            {
                reserve.gave();
                giveFrame(frame);
            }
        }
        giveRun();
    };
    /** Gives back a few of the kept frames no block has wanted for `KEPT_FOR_MS`. */
    const giveBackOld = ()=>{
        reserve.rested();
        if (kept.size === 0)
        {
            return;
        }
        const at = moment();
        for (let given = 0; given < GIVEN_AT_A_REST && kept.size > 0
            && at - kept.momentOf(kept.first) >= KEPT_FOR_MS; given++)
        {
            const frame = kept.shift() * FRAME;
            if (!isRead(frame, frame + FRAME) || !kept.add(frame / FRAME, at))
            {
                reserve.aged();
                giveFrame(frame);
            }
        }
        giveRun();
    };
    /** Frames of a free put off as they were read, and whether some may be kept past the bound. */
    let putOff = 0;
    let owing = false;
    /** Gives back a free's whole frames but the ones read, which are kept for a later free.
     * @param {number} from @param {number} to @param {string | undefined} caller */
    const giveUnread = (from, to, caller)=>{
        if (!isRead(from, to))
        {
            /** @type {NonNullable<typeof unback>} */ (unback)(from, to, caller);
            return;
        }
        owing = true;
        for (let frame = from; frame < to; frame += FRAME)
        {
            if (isRead(frame, frame + FRAME) && kept.add(frame / FRAME, moment()))
            {
                putOff++;
            }
            else
            {
                giveFrame(frame);
            }
        }
        giveRun();
    };
    /**
     * The kept frames [start, end) meets, taken out: given back before any other block is
     * backed (`reuse` false); a heap's block zeroes them, as frames committed again read,
     * or has one it cannot zero mapped again. Doom 3 read a pointer from a block on a kept
     * frame it had found zero when the frame was committed afresh, and faulted.
     * @param {number} start @param {number} end @param {boolean} reuse @param {boolean} own
     */
    const takeKept = (start, end, reuse, own)=>{
        for (let frame = start - start % FRAME; frame < end; frame += FRAME)
        {
            const later = kept.addedAfter(frame / FRAME);
            if (later < 0)
            {
                continue;
            }
            reuse ? reserve.used(later, moment() - kept.momentOf(frame / FRAME))
                : reserve.gaveWay();
            kept.delete(frame / FRAME);
            if (reuse && clean?.(frame, FRAME))
            {
                continue;
            }
            giveFrame(frame);
            if (reuse)
            {
                giveRun();
                back?.(frame, frame + FRAME, own ? 'heap large' : 'heap');
            }
        }
        giveRun();
    };
    /** Backs [start, end), the kept frames given back first where the memory has no room. */
    const backed = (/** @type {number} */ start, /** @type {number} */ end,
        /** @type {string | undefined} */ caller)=>
    {
        if (back === undefined || back(start, end, caller))
        {
            return true;
        }
        if (kept.size === 0)
        {
            return false;
        }
        // The ones read still too: here the memory has to come, and is waited for.
        while (kept.size > 0)
        {
            giveFrame(kept.shift() * FRAME);
        }
        giveRun();
        return back(start, end, caller);
    };

    /** How many frames are kept for a heap's next blocks. */
    const keptMost = ()=>(keep === 0 ? 0
        : Math.max(keep, Math.floor((size - freeBytes) / FRAME / KEPT_SHARE)));
    /** Return a whole block or the unused tail of a completed stream.
     * @param {number} address @param {number} capacity @param {any} owner
     * @param {FreeSpan | null} before  the free span that ends there */
    const returnSpan = (address, capacity, owner, before)=>{
        let spanBase = address;
        let spanEnd = address + capacity;
        if (before !== null)
        {
            spanBase = before.base;
            remove(before);
        }
        const after = gapFrom(spanEnd);
        if (after !== null)
        {
            spanEnd = after.base + after.size;
            remove(after);
        }
        // What held `before` is gone with the block, or is the split, which it may be joined over.
        if (address === split)
        {
            gapAtSplit = null;
        }
        insert(spanBase, spanEnd - spanBase);
        if (unback !== undefined)
        {
            // The frames the block touched that the free span now holds whole: any
            // other frame of the span was given back as it was left whole before.
            const low = Math.floor(address / FRAME) * FRAME;
            const high = Math.ceil((address + capacity) / FRAME) * FRAME;
            const from = low < spanBase ? low + FRAME : low;
            const to = high > spanEnd ? high - FRAME : high;
            if (to > from && ofHeap(owner) && keep > 0)
            {
                const at = moment();
                for (let frame = from; frame < to; frame += FRAME)
                {
                    if (!kept.add(frame / FRAME, at))
                    {
                        giveFrame(frame);
                    }
                }
                reserve.kept((to - from) / FRAME, kept.size);
                keepTo(keptMost(), (to - from) / FRAME + LOOKED_AT);
            }
            else if (to > from)
            {
                giveUnread(from, to, callerOf(owner, capacity >= OWN_FRAMES_FROM));
            }
            if (owing)
            {
                keepTo(keptMost(), LOOKED_AT);
                owing = kept.size > keptMost();
            }
        }
    };

    /** Each free span, in no order. @param {(span: FreeSpan) => void} each */
    const eachSpan = each=>parts.forEach(bins=>bins.forEach(bin=>bin.forEach(each)));

    if (size > 0)
    {
        insert(base, size);
    }

    /** `allocate`'s work, once. @param {number} bytes
     * @param {number | Asked} [options]  a number: its heap @returns {number} */
    const place = (bytes, options)=>{
        const {
            alignment: asked = least, owner = typeof options === 'number' ? options : null,
            reserving = false, past = false, whole: surface = false, lowest = false,
        } = typeof options === 'object' ? options : NOTHING_SAID;
        const whole = surface && least === ALIGNMENT_64;
        let alignment = asked;
        // A zero-byte request still yields a distinct pointer, because a
        // program compares it against NULL to decide whether it failed.
        const own = !reserving && bytes >= OWN_FRAMES_FROM;
        const capacity = own ? roundUp(bytes, FRAME)
            : Math.max(least, roundUp(bytes, least));
        // What has to be free for it: a whole block past a frame begins on frames nobody
        // has anything in, so they are backed in one call; the rest of its last is given on.
        const room = whole && capacity > FRAME ? roundUp(capacity, FRAME) : capacity;
        if (own || whole)
        {
            // Within a frame, a multiple of a power of two at least its size crosses no edge.
            alignment = Math.max(alignment, Math.min(FRAME,
                2 ** Math.ceil(Math.log2(capacity))));
        }
        if (capacity > size)
        {
            return refuse(LARGER, bytes);
        }
        // Room for the padding a coarser alignment may need in front: a
        // span begins on the least alignment, so at most this much.
        // Else a span of the size alone whose start the alignment already falls on.
        const part = past ? 1 : 0;
        const exact = alignment > least ? fit(room, part) : null;
        const span = lowest ? lowestFit(room, alignment, part)
            : fit(room + (alignment > least ? alignment - least : 0), part)
            ?? (exact !== null && roundUp(exact.base, alignment) + room
                <= exact.base + exact.size ? exact : null);
        if (span === null)
        {
            return refuse('no free span', bytes);
        }
        const start = roundUp(span.base, alignment);
        const end = start + capacity;
        const reuse = !reserving && ofHeap(owner);
        if (kept.size > 0 && !reuse)
        {
            takeKept(start, end, false, false);
        }
        if (!reserving && !backed(start, end, callerOf(owner, own)))
        {
            return refuse('the memory could not hold it', bytes, start);
        }
        if (kept.size > 0 && reuse)
        {
            takeKept(start, end, true, own);
        }
        takeOf(span, start, end, bytes, owner, reserving);
        handedTo = Math.max(handedTo, end);
        return start;
    };

    return {
        /**
         * `reserving`: address space, its pages held as committed; `past`: past the arena's split
         * (a 64-bit space's heap end); `whole`: a surface's, backed in one call at 64 bits, so
         * likely one run - a 32-bit process is one altogether; `lowest`: the lowest room.
         *
         * @param {number} bytes
         * @param {number | Asked} [options]  a number: the heap that owns it
         * @returns {number} the address, or 0 when nothing fits
         */
        allocate(bytes, options){
            let address = place(bytes, options);
            while (address === 0 && refused.last?.why !== LARGER && returning())
            {
                // Not refused yet: what came back may do.
                refused.count--;
                refused.byReason[/** @type {any} */ (refused.last).why]--;
                address = place(bytes, options);
            }
            return address;
        },

        /**
         * A block at exactly `address`, when the whole of it is free.
         *
         * What a program asks for when it names where its reservation goes: a
         * loader placing an image at its preferred base, a runtime rebuilding
         * a heap at the address a saved pointer expects. Unlike `allocate`
         * there is no choosing, so there is no bin to look in -- only the one
         * free span that could hold it, the gap before the block above.
         *
         * @param {number} address
         * @param {number} bytes
         * @param {Object} [options]
         * @param {any} [options.owner]
         * @param {boolean} [options.reserving]  as `allocate`'s
         * @param {boolean} [options.held]  kept from the program rather than handed
         *     to it -- the engine's own range, the system's shared page: `handedTo`
         *     stays where it is, as nothing of the program's is written there
         * @returns {boolean} false when any of the range is taken or outside the arena
         */
        allocateAt(address, bytes, { owner = null, reserving = false, held = false } = {}){
            const capacity = Math.max(least, roundUp(bytes, least));
            const start = wholeAddress(address);
            const end = start + capacity;
            if (start % least !== 0 || start < base || end > base + size)
            {
                return false;
            }
            const next = byAddress.above(start);
            const gap = start < split && (next === undefined || next.address >= split)
                && split !== arenaEnd ? gapAtSplit : next === undefined ? gapAtEnd : next.gap;
            const span = gap !== null && gap.base <= start && gap.base + gap.size >= end
                ? gap : null;
            if (span !== null && kept.size > 0)
            {
                takeKept(start, end, false, false);
            }
            if (span === null || (!reserving && !backed(start, end, callerOf(owner))))
            {
                return false;
            }
            // Kept from the program, it reads nothing there: nothing to clean.
            takeOf(span, start, end, bytes, owner, reserving || held);
            if (!held)
            {
                handedTo = Math.max(handedTo, end);
            }
            return true;
        },

        /**
         * @param {number} address
         * @returns {boolean} false when the address is not the start of a live block
         */
        free(address){
            const block = blockAt(address);
            if (block === null)
            {
                return false;
            }
            byAddress.remove(address);
            liveBlocks--;
            const before = address === split ? gapAtSplit : block.gap;
            block.gap = null;
            returnSpan(address, block.capacity, block.owner, before);
            spareBlocks.push(block);
            return true;
        },

        /**
         * A live block made two where it lies, the second from `at` on: nothing is given back to
         * the arena or taken from it, so each half holds what it held.
         *
         * @param {number} address @param {number} at  inside it, on the arena's step
         * @returns {boolean}
         */
        divide(address, at){
            const block = blockAt(address);
            if (block === null || at <= address || at >= address + block.capacity
                || at % least !== 0)
            {
                return false;
            }
            const first = at - address;
            const rest = blankBlock();
            rest.address = at;
            rest.capacity = block.capacity - first;
            rest.size = Math.max(0, block.size - first);
            rest.owner = block.owner;
            rest.placing = ++placings;
            rest.fresh = block.fresh;
            rest.recycledTo = Math.max(at, block.recycledTo ?? at);
            rest.stale = undefined;
            block.capacity = first;
            block.size = Math.min(block.size, first);
            block.recycledTo = Math.min(at, block.recycledTo ?? at);
            if (block.stale !== undefined)
            {
                divideStale(block, rest);
            }
            byAddress.insert(rest);
            liveBlocks++;
            return true;
        },

        /** @param {number} address @returns {HeapBlock | null} */
        block: blockAt,

        /** Gives back every frame kept for a heap's next blocks: HeapCompact, HeapDestroy. */
        giveBackKept: ()=>keepTo(0),

        giveBackOld,

        /** What the kept frames were worth (`heap-reserve.js`). */
        reserve: ()=>reserve.diagnostics(kept.size,
            kept.size === 0 ? 0 : moment() - kept.momentOf(kept.first)),

        /**
         * The live block an address falls inside, rather than the one it
         * starts. A reservation is committed a page at a time, and every page
         * after the first is an interior address of a block the allocator
         * already handed out.
         *
         * @param {number} address
         * @returns {HeapBlock | null}
         */
        blockContaining(address){
            const block = byAddress.atOrBefore(address);
            return block !== undefined && address < block.address + block.capacity ? block : null;
        },

        /**
         * The last live block starting at or below an address, or null.
         *
         * @param {number} address
         * @returns {HeapBlock | null}
         */
        blockAtOrBefore: address=>byAddress.atOrBefore(address) ?? null,

        /**
         * The first live block starting above an address.
         *
         * @param {number} address
         * @returns {HeapBlock | null}
         */
        blockAbove: address=>byAddress.above(address) ?? null,
        /** The one after the last `blockAbove` or `nextBlock` answered.
         * @returns {HeapBlock | null} */
        nextBlock: ()=>byAddress.next() ?? null,

        /**
         * Adjusts the reported size within the original reservation. Allowing
         * growth into adjacent free space would make success depend on layout.
         *
         * @param {number} address @param {number} bytes
         * @param {boolean} [trim] return the unused tail to the arena
         * @returns {boolean} whether the block could stay where it is
         */
        resize(address, bytes, trim = false){
            const block = blockAt(address);
            if (block === null || bytes > block.capacity)
            {
                return false;
            }
            block.size = bytes;
            if (trim)
            {
                const fitted = Math.max(least, roundUp(bytes, least));
                const spare = block.capacity - fitted;
                if (spare > 0)
                {
                    block.capacity = fitted;
                    returnSpan(address + fitted, spare, block.owner, null);
                }
            }
            return true;
        },

        /** @returns {{ base: number, size: number }[]} every free span */
        freeSpans(){
            /** @type {{ base: number, size: number }[]} */
            const spans = [];
            eachSpan(span=>void spans.push({ base: span.base, size: span.size }));
            return spans;
        },

        /** @param {any} owner @returns {number[]} */
        owned(owner){
            const addresses = [];
            for (let block = byAddress.above(-1); block; block = byAddress.next())
            {
                if (block.owner === owner)
                {
                    addresses.push(block.address);
                }
            }
            return addresses;
        },

        /** @param {any} owner @param {number} header */
        ownedBytes(owner, header){
            let bytes = 0;
            for (let block = byAddress.above(-1); block; block = byAddress.next())
            {
                if (block.owner === owner)
                {
                    bytes += block.size + header;
                }
            }
            return bytes;
        },

        /**
         * The first arena address never inside a block: above it the arena is
         * as untouched as it was given, which a caller handing the memory to
         * another process trusts to know what it has to zero.
         */
        handedTo: ()=>handedTo,
        /**
         * Where the bytes a gone process left in the arena end (`dirtyTo`): with
         * `handedTo`, what of the arena a process taking the memory next may find
         * written.
         */
        dirtyTo: ()=>inheritedTo,

        /** The free spans' total, without walking them. */
        freeTotal: ()=>freeBytes,

        diagnostics(){
            let used = 0;
            /** @type {any} */
            let highest = null;
            for (let block = byAddress.above(-1); block; block = byAddress.next())
            {
                used += block.capacity;
                highest = block;
            }
            let largestFree = 0;
            eachSpan(span=>{
                largestFree = Math.max(largestFree, span.size);
            });
            // A large free total next to a small largest span is
            // fragmentation, and it is the reason an allocation fails while
            // the heap looks half empty.
            // The block highest in the arena and whose it is: its owner says why it is there.
            const ownerOf = (/** @type {any} */ owner)=>(owner === null || owner === undefined
                ? 'none' : typeof owner === 'number' ? `0x${(owner >>> 0).toString(16)}`
                    : typeof owner === 'string' ? owner
                        : String(owner.name ?? owner.kind ?? 'object'));
            return { blocks: liveBlocks, used, free: freeBytes, largestFree, handedTo, refused,
                keptFrames: kept.size, framesPutOff: putOff,
                highest: highest === null ? null : { address: highest.address,
                    capacity: highest.capacity, owner: ownerOf(highest.owner) } };
        },

        /**
         * What the live blocks hold by owner, the most first: a heap's handle,
         * VirtualAlloc's, an image's -- who filled the arena, when an
         * allocation is refused for want of room.
         *
         * @param {number} [count]
         * @returns {{ owner: any, bytes: number, blocks: number }[]}
         */
        owners(count = 5){
            /** @type {Map<any, { owner: any, bytes: number, blocks: number }>} */
            const byOwner = new Map();
            for (let block = byAddress.above(-1); block; block = byAddress.next())
            {
                const entry = byOwner.get(block.owner)
                    ?? { owner: block.owner, bytes: 0, blocks: 0 };
                entry.bytes += block.capacity;
                entry.blocks++;
                byOwner.set(block.owner, entry);
            }
            return [...byOwner.values()].sort((a, b)=>b.bytes - a.bytes).slice(0, count);
        },
    };
}

/**
 * A view of a section, as mapping.js records it for VirtualQuery: its base and length,
 * whether it writes through, the protection it was mapped with (`protect`, its
 * AllocationProtect: PAGE_EXECUTE_WRITECOPY for an image's), whether its
 * section is the page file's (`anonymous`), each page VirtualProtect has
 * given another protection (`pages`), the watch its copy-on-write pages are
 * written under and the pages it found copied (`copies`), and an image's sections, each with the
 * protection its pages start with.
 *
 * @typedef {{ base: number, length: number, writable: boolean, protect?: number,
 *     anonymous?: boolean,
 *     pages?: Map<number, number>, copies?: ViewCopies,
 *     prepareCopy?: (from: number, to: number) => boolean,
 *     sections?: { start: number, end: number, protect: number }[] }} ViewRegion
 */

/**
 * The engine's watch over a view's writes, for its copy-on-write pages: a
 * written one is the process's own copy from then on, read-write. Undefined
 * until a page of the view is first copy-on-write; null where the engine
 * cannot tell writes, and then such a page keeps its protection (A248).
 *
 * @typedef {{ watch: { take: (address: number, length: number) => number[] }
 *     | null | undefined, copied?: Set<number> }} ViewCopies
 */

/**
 * The protection a view's page has now: what VirtualProtect last gave it,
 * else what its image section or the view itself was mapped with; an image's
 * headers, and a page of it no section holds, read-only.
 *
 * @param {ViewRegion} view
 * @param {number} page
 * @returns {number}
 */
const viewPageProtection = (view, page)=>{
    const given = view.pages?.get(page);
    if (given !== undefined)
    {
        return given;
    }
    if (view.sections)
    {
        const rva = page - view.base;
        return view.sections.find(each=>rva >= each.start && rva < each.end)?.protect
            ?? PAGE_READONLY_VIEW;
    }
    return view.protect ?? (view.writable ? PAGE_READWRITE_VIEW : PAGE_READONLY_VIEW);
};

/**
 * @typedef {Object} HeapHost
 * @property {{ base: number, size: number }} arena   Guest bytes to allocate out of.
 * @property {() => number | null} [commitRoom]  The bytes the run may still commit, null where
 *           it counts none.
 * @property {number} [physicalMemory]  The machine's RAM as the program is told it: the
 *     run's limit on what it may be given; the arena's size where not given.
 * @property {number} [pageFile]  The page file's room: the commit limit is the RAM and it
 *     (the run's memory's `limit` past its `hot`); twice the RAM where not given.
 * @property {(from: number, to: number, caller?: string, given?: number[]) => boolean} [back]
 *     Backs [from, to) or returns false. `given`: filled with the spans of frames given by
 *     this very call, which read zero.
 * @property {(address: number) => boolean} [backed]  Whether the frame of an address is held.
 * @property {(from: number, to: number, caller?: string) => void} [unback]
 *     Gives back whole frames the guest no longer holds.
 * @property {(kind: 'discard' | 'offer' | 'reclaim' | 'pageIn', from: number, to: number)
 *     => boolean} [hint]  The program's word about [from, to) said to the memory's frames
 *           (the memory layer's `hint`): false only where a reclaim found contents gone.
 * @property {(from: number, to: number) => boolean | void} [own]  An image's pages of
 *           [from, to) made writable are the program's own copy (the memory layer's `own`):
 *           false where there is no commit for them.
 * @property {number} [pointerSize]  8 in a 64-bit process, whose
 *           MEMORY_BASIC_INFORMATION and MEM_ADDRESS_REQUIREMENTS are wider.
 * @property {any} [allocator]  An allocator over that arena, when one is shared.
 * @property {() => number} [processCount]
 * @property {() => number} [threadCount]
 * @property {(address: number, length: number) => void} [assertWrite]
 *     Check a whole output before the first field is changed.
 * @property {import('../common/guest.js').Guest} guest
 * @property {(code: number) => void} setLastError
 * @property {(handle: number, right: number) => import('./process-target.js').ProcessTarget}
 *     [processTarget]  The process a handle names, if it carries the right (`process-target.js`).
 * @property {import('./cross-process.js').AskHost['askChild']} [askChild]
 *           A call made in a child where it runs; absent, no child is reached.
 * @property {() => any} [currentThread]
 * @property {(thread: any, code: number) => void} [setLastErrorFor]
 * @property {(address: number) => { base: number, size: number, kind?: string } | null} [regionAt]
 * @property {(address: number) => ViewRegion | null}
 *     [viewAt]  The view of a section an address is in (mapping.js): VirtualQuery answers
 *     its pages as Windows does, MEM_MAPPED and as long as the view; an image's view
 *     MEM_IMAGE, each of its sections (RVAs, end exclusive) with its own protection.
 *     VirtualProtect and a commit change a plain view's pages (`pages`).
 *           The memory layer's region map, when the assembling caller wired one.
 *           A region of kind `image` is answered as MEM_IMAGE.
 *           Without it VirtualQuery knows only the arena.
 * @property {() => number} [mappedTop]  One past the highest region mapped: a 64-bit
 *           process's space reaches past an image placed above 4 GiB, where VirtualQuery
 *           answers it.
 * @property {(address: number) => { base: number, size: number } | null} [nextRegionAfter]
 *           The mapped region with the lowest base above an address, when the
 *           assembling caller wired one. VirtualQuery uses it to coalesce a
 *           free gap into one answer instead of one page; without it a free
 *           gap is reported as running to the top of user address space.
 * @property {(api: string, detail: string, kind?: string) => void} [divergence]
 *           Where a refused allocation is reported: a program that is told it
 *           has run out of memory says so in its own words and exits, and
 *           without this nothing says how much it asked for and what was left.
 * @property {ReturnType<typeof import('./guest-heap.js').createGuestHeap>} [guestHeap]
 *           The small blocks the guest allocates and frees itself
 *           (`guest-heap.js`), with `allocator` its `wrap()`: a heap is then its
 *           control block, and HeapAlloc, HeapFree, HeapSize and HeapReAlloc are
 *           guest code that falls back to the handlers here.
 * @property {(what: 'protect' | 'free') => void} [reprotected]  told of each VirtualProtect and
 *     VirtualFree asked for, for a report
 * @property {ReturnType<typeof import('./heap-handed.js').createHeapHanded>} [handed]
 *           Told of the HeapAlloc and HeapFree the guest handed over.
 * @property {(bytes: number) => number} [allocateCode]  Pages of their own for
 *           that code (`code-arena.js`).
 * @property {(address: number, length: number, open: boolean) => boolean} [pageAccess]
 *           Opens or closes pages to the program (the memory layer's `pageAccess`):
 *           a reservation's pages not committed, and those protected
 *           PAGE_NOACCESS, fault on any access, as on Windows. False where the
 *           processor does not fault a read, and then every page reads.
 * @property {() => void} [readsDenied]  The program closed pages of its own to a read: one
 *           there has to fault from now on, whatever that costs the others (the memory
 *           layer's `readsDenied`).
 * @property {(bytes: number) => boolean} [charge]  Bytes the guest is given past its
 *           arena taken from the machine's memory (the memory layer's `charge`), false
 *           where it has no room.
 * @property {(address: number, length: number) => ({ take: (address: number,
 *     length: number) => number[] } | null)} [watchWrites]  The engine's watch over a
 *     range's writes (the memory layer's `watchWrites`): `take` answers the pages, by
 *     number, written since it last looked; null where the engine cannot tell.
 */

/**
 * FlushInstructionCache's handler, the reference of its guest code (`inguest.js`).
 */
const flushInstructionCache = {
    sig: 'BOOL FlushInstructionCache(HANDLE hProcess, LPCVOID lpBaseAddress, SIZE_T dwSize)',
    handler: ()=>1,
};

/**
 * Builds the function table: name -> { sig, handler }.
 *
 * All of these are stdcall, which is the bridge's default, so none of them
 * says so.
 *
 * Every heap shares the one arena and a heap handle is an ownership tag over
 * it: HeapCreate's sizes are advisory even on Windows (a private heap grows),
 * and honouring them by carving the arena would only produce failures Windows
 * would not have. What the tag buys is the part programs do observe --
 * HeapDestroy releasing exactly its own blocks, and a pointer freed against the
 * wrong heap failing.
 *
 * @param {HeapHost} host
 */
export function createHeapFunctions(host){
    const { guest } = host;
    const MEMORY_BASIC_INFORMATION = memoryBasicInformation(host.pointerSize);
    /** This process's user address space's end, read when asked (`userSpaceTop`). */
    const spaceTop = ()=>Math.max(userSpaceTop(host.arena),
        host.pointerSize === 8 && host.mappedTop ? host.mappedTop() + 0x10000 : 0);
    // One allocator for the whole arena, whoever asks. The caller may bring its
    // own so that everything guest memory is handed out from -- the heap, a DIB
    // section, COM task memory -- comes from the same free list rather than from
    // arenas carved up in advance into sizes nobody can predict.
    const guestHeap = host.guestHeap ?? null;
    // Only the wrapper for this heap knows a handle passed in place of
    // options. The bare arena would take it for an allocation with no owner.
    if (guestHeap && host.allocator?.guestHeap !== guestHeap)
    {
        throw new TypeError('expected the guest heap allocator for this process');
    }
    const allocator = host.allocator ?? createHeapAllocator(host.arena);
    /** The arena's free bytes; a wrapped allocator without the running total walks its spans. */
    const freeInArena = ()=>(/** @type {any} */ (allocator).freeTotal?.()
        ?? allocator.diagnostics().free);
    /**
     * The machine's memory as the program is told it now: its RAM (`physicalMemory`,
     * the run's limit on what it is given) and what of it is free - no more than the
     * RAM less what the arena has handed out, nor than the arena has left, nor than the run
     * may still commit (`commitRoom`), which its own tables and rings make less - and the
     * arena's free bytes, the address space left.
     */
    const word = guest.pointerSize;
    /** @param {number} free @param {number} total */
    const available = (free, total)=>Math.max(0,
        Math.min(total - Math.max(0, host.arena.size - free), free, commitRoom()));
    const commitRoom = ()=>host.commitRoom?.() ?? Infinity;

    /** Narrow SIZE_T fields saturate together instead of wrapping at 4 GiB.
     * @param {number} at @param {number} value */
    const setSize = (at, value)=>guest.set32(at, Math.min(value, 0xffffffff));

    /**
     * MEMORYSTATUS starts with two DWORDs followed by six SIZE_Ts.
     * MEMORYSTATUSEX uses seven quadwords on either machine.
     *
     * @param {number} at @param {boolean} extended
     */
    const writeStatus = (at, extended)=>{
        const free = freeInArena();
        const total = host.physicalMemory ?? host.arena.size;
        const avail = available(free, total);
        const pageFile = host.pageFile ?? 2 * total;
        const stride = extended ? 8 : word;
        const size = extended ? MEMORYSTATUSEX_SIZE : 8 + 6 * stride;
        const set = stride === 4 ? setSize : guest.set64;
        host.assertWrite?.(at, size);
        guest.set32(at, size);
        guest.set32(at + 4, total === 0 ? 0 : Math.round((total - avail) / total * 100));
        set(at + 8, total);
        set(at + 8 + stride, avail);
        // The commit limit includes the page file.
        set(at + 8 + 2 * stride, total + pageFile);
        set(at + 8 + 3 * stride, Math.min(avail + pageFile, commitRoom()));
        set(at + 8 + 4 * stride, extended ? host.arena.size : total);
        set(at + 8 + 5 * stride, free);
        if (extended)
        {
            guest.set64(at + 56, 0);
        }
    };
    /** The most the arena has had handed out at any GetProcessMemoryInfo. */
    let peakUsed = 0;

    /** Handles are opaque to the guest: only ever compared, never dereferenced. */
    let nextHeap = 4;
    const newHandle = ()=>{
        nextHeap += 4;
        return nextHeap;
    };

    // A heap is its control block where the guest keeps its small blocks, and
    // a number of the host's own where the arena had no room for one.
    const makeHeap = ()=>guestHeap?.createHeap() || newHandle();

    const processHeap = makeHeap();
    const heaps = new Set([processHeap]);
    /** Heaps made with HEAP_NO_SERIALIZE, which cannot take the low-fragmentation heap. */
    const unserialized = new Set();
    /** Heaps the program turned the low-fragmentation heap on for. */
    const lowFragmentation = new Set();
    /**
     * Fixed heaps - made with a maximum size - and the bytes their blocks may
     * take, the heap's own records taken off.
     *
     * @type {Map<number, number>}
     */
    const bounded = new Map();
    /**
     * Whether a fixed heap has room for a block of `size` in place of one of
     * `previous`: no block of one is as large as the virtual-memory threshold
     * (HeapAlloc's documented limit for a heap that does not grow), and its
     * blocks with their headers stay within its maximum. Any other heap grows.
     *
     * @param {number} heap @param {number} size @param {number} previous
     */
    const fits = (heap, size, previous)=>{
        const room = bounded.get(heap);
        if (room === undefined)
        {
            return true;
        }
        if (size >= ((host.pointerSize ?? 4) === 8 ? FIXED_HEAP_LARGEST_64 : FIXED_HEAP_LARGEST))
        {
            return false;
        }
        const taken = allocator.ownedBytes(heap, BLOCK_HEADER);
        return taken - (previous === 0 ? 0 : previous + BLOCK_HEADER) + size + BLOCK_HEADER <= room;
    };

    /**
     * An allocation the arena could not serve, said with what was asked and
     * what was left, since the program will only say it ran out of memory.
     *
     * @param {string} api @param {number} size
     */
    const refused = (api, size)=>{
        const state = allocator.diagnostics();
        /** @param {any} owner */
        const named = owner=>(typeof owner === 'number' ? `heap 0x${owner.toString(16)}`
            : owner === VIRTUAL ? 'VirtualAlloc' : String(owner));
        const holders = (allocator.owners?.() ?? [])
            .map((/** @type {{ owner: any, bytes: number, blocks: number }} */ one)=>
                `${named(one.owner)} ${one.bytes} in ${one.blocks}`).join(', ');
        // A span that fits and still no block: the guest's memory could not
        // grow to it, the machine's memory full (`reach`), not the arena.
        const cause = state.largestFree >= size
            ? 'the machine\'s memory has no room for it, its arena having'
            : 'the arena has';
        host.divergence?.(api, `${size} bytes refused: ${cause} ${state.largestFree} largest free`
            + ` of ${state.free} free, ${state.used} used in ${state.blocks} blocks`
            + (holders ? ` (${holders})` : ''));
    };

    /**
     * A SIZE_T argument whole: in a 64-bit process its high dword comes beside
     * the low one (`pointerArg`), and a heap's block is below 4 GiB, where the
     * host reads it by a dword - refused, not its low half taken.
     */
    const wholeSize = pointerArg;

    /** @param {number} address @param {number} length */
    const zero = (address, length)=>{
        if (length > 0)
        {
            guest.fill(address, 0, length);
        }
    };

    /**
     * What a reservation holds of [from, from + length) zeroed: a frame given back reads zero
     * when it is given again, and a fill of it would fault as a stray pointer's.
     *
     * @param {number} from @param {number} length
     */
    const zeroHeld = (from, length)=>{
        const { backed: held } = host;
        if (!held)
        {
            zero(from, length);
            return;
        }
        const end = from + length;
        let run = from;
        for (let at = from; at < end; at = (Math.floor(at / FRAME) + 1) * FRAME)
        {
            if (!held(at))
            {
                zero(run, at - run);
                run = (Math.floor(at / FRAME) + 1) * FRAME;
            }
        }
        zero(run, end - run);
    };

    /** The spans of frames a commit was given by its own `roomTo`, where each begins and ends,
     * upwards: one list, filled anew for each. @type {number[]} */
    const newFrames = [];
    /**
     * [from, to) zeroed but what lies in frames the same call was given (`newFrames`): those
     * are zero as they come, and a write would have each page of them held.
     *
     * @param {number} from @param {number} to
     */
    const zeroOld = (from, to)=>{
        let at = from;
        for (let i = 0; i < newFrames.length && at < to; i += 2)
        {
            zero(at, Math.min(newFrames[i], to) - at);
            at = Math.max(at, newFrames[i + 1]);
        }
        zero(at, to - at);
    };

    /**
     * A block handed over as zeroes, at the price of what it actually costs.
     *
     * The observable contract is exact -- the caller reads zeroes -- but a
     * block out of arena that has never been handed out is already zero, and
     * writing a megabyte of zeroes over a megabyte of zeroes is a memset the
     * program pays for inside its own call. Windows pays nothing there either:
     * a committed page is backed and reads as zero, and the cost of making it
     * so is spread over the program's own first writes.
     *
     * Recycled memory is the case that has to be cleared, and it is the one
     * that matters: without it one allocation's data leaks into the next.
     *
     * @param {number} address @param {number} length  To the end of its last pointer (`zeroedTo`).
     */
    const zeroHandedOver = (address, length)=>{
        if (!allocator.block(address)?.fresh)
        {
            zero(address, zeroedTo(length, guest.pointerSize));
        }
    };
    /**
     * A reservation handed over: what this process left there before zeroed, as
     * every reservation reads zero; what a gone process left (`dirtyTo`) zeroed
     * now only where the call commits it, and otherwise noted as given back, so
     * each page is zeroed as it is committed (`takeBack`) -- a runtime reserving
     * hundreds of megabytes and committing a few made all of them resident.
     *
     * @param {number} address @param {number} span @param {boolean} committing
     */
    const handOverReservation = (address, span, committing)=>{
        // No heap's any more, nor what its pages were given.
        heapPages.clear(address, address + span);
        const block = allocator.block(address);
        if (block?.fresh)
        {
            return;
        }
        if (committing || !block)
        {
            if (committing)
            {
                zeroOld(address, address + span);
            }
            else
            {
                zeroHeld(address, span);
            }
            return;
        }
        const end = address + span;
        /** @type {{ from: number, to: number }[]} */
        const kept = block.stale ?? [];
        const stale = kept.filter(range=>range.from < end)
            .map(range=>({ from: range.from, to: Math.min(range.to, end) }));
        // What this process handed out there before, but what a gone one left.
        let from = address;
        for (const range of [...stale, { from: end, to: end }])
        {
            const to = Math.min(range.from, Math.max(address, block.recycledTo ?? end));
            if (to > from)
            {
                zeroHeld(from, to - from);
            }
            from = Math.max(from, range.to);
        }
        if (stale.length > 0)
        {
            decommitted.set(address, stale);
        }
    };

    /**
     * Reservations with pages the program gave back, as the ranges it gave.
     *
     * A decommitted page is gone on Windows, and committing it again yields a
     * fresh zero-filled one. Page-level commit state is not modelled here, so
     * what is modelled is that promise: the ranges are noted, and cleared when
     * the program commits inside them again. Noted rather than cleared at the
     * decommit, so a program that never asks for the memory back never pays
     * for it. Kept apart rather than as one range around them all, because a
     * page between two that were given back is still committed, and committing
     * it again must leave what the program put there.
     *
     * @type {Map<number, { from: number, to: number }[]>}
     */
    const decommitted = new Map();

    /**
     * The pages of each reservation that are committed, as ordered ranges
     * that never touch. Page-level commit changes nothing about what the
     * guest can read here, but VirtualQuery reports it: an allocator asks
     * which pages of its reservation it has committed before it commits more.
     *
     * @type {Map<number, { from: number, to: number }[]>}
     */
    const committed = new Map();

    /**
     * The pages of each reservation the processor is to refuse, committed or
     * not: those protected PAGE_NOACCESS, and those carrying PAGE_GUARD until
     * their first touch (`GUARD_PAGES`); in runs.
     *
     * @type {Map<number, ReturnType<typeof createPageRuns<true>>>}
     */
    const unreadable = new Map();

    /**
     * What each reservation was given, as VirtualQuery answers it: the
     * protection it was reserved with (AllocationProtect) and each committed
     * page's, as its last commit or VirtualProtect set it, in runs (`page-runs.js`).
     * Only NOACCESS and PAGE_GUARD are enforced (`unreadable`); the rest is
     * what the program asked and reads back.
     *
     * @type {Map<number, { allocation: number,
     *     pages: ReturnType<typeof createPageRuns<number>> }>}
     */
    const protections = new Map();

    /**
     * The reservations that are placeholders, by base, and the allocations
     * that replaced one, which a release with MEM_PRESERVE_PLACEHOLDER turns
     * back into it.
     *
     * @type {Set<number>}
     */
    const placeholders = new Set();
    /** @type {Set<number>} */
    const replaced = new Set();

    /**
     * The protections a loaded image's pages were given - by VirtualProtect,
     * or by the first write to a copy-on-write page (`watch`, armed when the
     * loader maps it) - by the image's base, with what tells that image from
     * one mapped at the same base after it is gone: the arena block the
     * loader took for it (a new load is a new block, its headers the same or
     * not - a program that writes one DLL file over and over with only a
     * section's characteristics changed loads each at the same base with the
     * same stamp), and the header fields for an image mapped as a region.
     *
     * @typedef {{ holder: number | null, stamp: number[], pages: Map<number, number>,
     *     watch?: { take: (address: number, length: number) => number[] } | null,
     *     copied?: Set<number> }} ImageRecord
     * @type {Map<number, ImageRecord>}
     */
    const imageProtections = new Map();

    /**
     * The image `page` is in - an arena block the loader took for one, or a
     * region mapped as one - with its layout read from its headers; null
     * elsewhere, or where the headers are no image's.
     *
     * @param {number} page
     * @returns {AskedImage | null}
     */
    const imageAt = page=>{
        const block = allocator.blockContaining(page);
        const region = block ? null : host.regionAt?.(page) ?? null;
        const base = block?.owner === 'image' ? block.address
            : region?.kind === 'image' ? region.base : null;
        if (base === null)
        {
            return null;
        }
        const asked = imagesAsked.get(base);
        const holder = block?.placing ?? null;
        if (asked?.mapped && asked.holder === holder)
        {
            return page < base + asked.layout.size ? asked : null;
        }
        const layout = imageLayout(guest, base, asked?.layout);
        if (!layout || page >= base + layout.size)
        {
            return null;
        }
        const record = imageProtections.get(base);
        const kept = record && record.holder === holder && sameStamp(record.stamp, base)
            ? record : null;
        if (asked && asked.layout === layout && asked.holder === holder)
        {
            asked.kept = kept;
            return asked;
        }
        const image = { base, layout, holder, kept, mapped: false };
        imagesAsked.set(base, image);
        return image;
    };
    /**
     * What each image was last found to be: a program that compares strings of its own image, or
     * walks its memory, asks of the same few without end.
     *
     * @typedef {{ base: number, layout: import('./image-protection.js').ImageLayout,
     *     holder: number | null, kept: ImageRecord | null, mapped: boolean }} AskedImage
     *     mapped: the loader told of it, so its layout stands whatever its headers say later
     * @type {Map<number, AskedImage>}
     */
    const imagesAsked = new Map();

    /**
     * The record of an image's own protections, made when first needed.
     *
     * @param {AskedImage} image
     * @returns {ImageRecord}
     */
    const imageRecord = image=>{
        if (!image.kept)
        {
            image.kept = { holder: image.holder, stamp: imageStamp(image.base), pages: new Map() };
            imageProtections.set(image.base, image.kept);
        }
        return image.kept;
    };

    /**
     * The copy-on-write pages of an image written since the last look become
     * the process's own, read-write (`writtenCopy`), as `takeCopies` makes a
     * view's. Only [from, to) is looked at.
     *
     * @param {AskedImage} image
     * @param {number} from @param {number} to
     */
    const takeImageCopies = (image, from, to)=>{
        const watch = image.kept?.watch;
        if (!watch || to <= from)
        {
            return;
        }
        for (const number of watch.take(from, to - from))
        {
            const page = number * PAGE_SIZE;
            const now = imagePageProtection(image, page);
            const record = /** @type {ImageRecord} */ (image.kept);
            if (copyOnWrite(now))
            {
                record.pages.set(page, writtenCopy(now));
                (record.copied ??= new Set()).add(page);
            }
        }
    };

    /**
     * The loader mapped and bound an image at `base`. Its pages have their
     * protection from here on, as Windows gives it once: a packer that puts
     * the original headers back changes none. Where it has copy-on-write
     * pages, their writes are watched from now on - the loader's own writes
     * before this are its making, as Windows' are.
     *
     * @param {number} base
     */
    const imageMapped = base=>{
        // cold: once an image mapped. What an earlier one at the base was and was given is gone.
        imagesAsked.delete(base);
        imageProtections.delete(base);
        const image = imageAt(base);
        if (!image)
        {
            return;
        }
        image.mapped = true;
        if (!image.layout.runs.some(run=>copyOnWrite(run.protect)))
        {
            return;
        }
        imageRecord(image).watch = host.watchWrites?.(image.base, image.layout.size) ?? null;
    };

    /**
     * TimeDateStamp, CheckSum and SizeOfImage, which a different image at the
     * same base does not share. @param {number} base
     */
    const imageStamp = base=>{
        const nt = base + guest.u32(base + 0x3c);
        return [guest.u32(nt + 8), guest.u32(nt + 24 + 64), guest.u32(nt + 24 + 56)];
    };
    /** Whether the image at a base is of this stamp still.
     * @param {number[]} stamp @param {number} base */
    const sameStamp = (stamp, base)=>{
        const nt = base + guest.u32(base + 0x3c);
        return guest.u32(nt + 8) === stamp[0] && guest.u32(nt + 24 + 64) === stamp[1]
            && guest.u32(nt + 24 + 56) === stamp[2];
    };

    /**
     * An image page's protection now: what VirtualProtect last gave it, else
     * its section's.
     *
     * @param {AskedImage} image @param {number} page
     */
    const imageRun = (image, page)=>{
        const offset = page - image.base;
        const runs = image.layout.runs;
        return runs[firstEndingAfter(runs, offset)];
    };

    /** @param {AskedImage} image @param {number} page */
    const imagePageProtection = (image, page)=>image.kept?.pages.get(page)
        ?? imageRun(image, page)?.protect ?? PAGE_NOACCESS;

    /**
     * Pass the seven fields synchronously. A caller that wants only a page's
     * state never has to build a MEMORY_BASIC_INFORMATION or a field array.
     *
     * @template T
     * @typedef {(out: any, base: number, allocationBase: number, allocationProtect: number,
     *     size: number, state: number, protect: number, type: number) => T} RegionAnswer
     */

    /** @type {RegionAnswer<number>} */
    const writeRegion = (out, base, allocationBase, initial, size, state, protect, type)=>{
        const fields = MEMORY_BASIC_INFORMATION;
        host.assertWrite?.(out, fields.SIZE);
        guest.setPtr(out + fields.BaseAddress, base);
        guest.setPtr(out + fields.AllocationBase, allocationBase);
        guest.set32(out + fields.AllocationProtect, initial);
        if (word === 8)
        {
            guest.set32(out + 20, 0); // PartitionId and alignment
            guest.set32(out + 44, 0);
        }
        guest.setPtr(out + fields.RegionSize, size);
        guest.set32(out + fields.State, state);
        guest.set32(out + fields.Protect, protect);
        guest.set32(out + fields.Type, type);
        return fields.SIZE;
    };

    /** @type {RegionAnswer<number>} */
    const attributesOf = (out, base, allocation, initial, size, state, protect, type)=>{
        const shared = type === MEM_IMAGE;
        return state !== MEM_COMMIT ? 0
            : 1 | (shared ? 1 << 1 : 0) | (protect & 0x7ff) << 4 | (shared ? 1 << 15 : 0);
    };

    /** @type {RegionAnswer<boolean>} */
    const isReadable = (out, base, allocation, initial, size, state, protect)=>
        state === MEM_COMMIT && (protect & (PAGE_NOACCESS | PAGE_GUARD)) === 0;

    /** A run of pages into its asker's array (`PageState`). @type {RegionAnswer<void>} */
    const pageState = (into, base, allocation, initial, size, state, protect)=>{
        into[PageRun.STATE] = state;
        into[PageRun.PROTECT] = protect;
        into[PageRun.END] = base + size;
    };

    /**
     * Whether a block is an allocation of its own to VirtualQuery, where the heap's before it end.
     *
     * @param {HeapBlock} block
     */
    const isApart = block=>block.owner === VIRTUAL || block.owner === STACKS
        || block.owner === TABLES || block.owner === CODE;

    /**
     * VirtualQuery's answer inside a loaded image: MEM_IMAGE, allocated
     * PAGE_EXECUTE_WRITECOPY from its base, the run of pages sharing this
     * one's protection.
     *
     * @template T
     * @param {AskedImage} image @param {number} page
     * @param {RegionAnswer<T>} answer @param {any} out @param {number} [until]
     * @returns {T}
     */
    const imageAnswer = (image, page, answer, out = 0, until = Infinity)=>{
        if (!image.kept)
        {
            const run = imageRun(image, page);
            return answer(out, page, image.base, IMAGE_ALLOCATION_PROTECT,
                image.base + run.to - page, MEM_COMMIT, run.protect, MEM_IMAGE);
        }
        // The writes found are taken as a view's are (`regionAnswer`): through
        // a copy-on-write run in doubling steps, and at a copy-on-write page
        // that ends any other run; never the rest of the image.
        let taken = page + PAGE_SIZE;
        takeImageCopies(image, page, taken);
        const protect = imagePageProtection(image, page);
        const copying = copyOnWrite(protect);
        const end = Math.min(image.base + image.layout.size, until);
        let to = page + PAGE_SIZE;
        while (to < end)
        {
            if (copying && to >= taken)
            {
                const ahead = Math.min(end, to + Math.max(PAGE_SIZE, to - page));
                takeImageCopies(image, taken, ahead);
                taken = ahead;
            }
            let next = imagePageProtection(image, to);
            if (next !== protect && !copying && copyOnWrite(next))
            {
                takeImageCopies(image, to, to + PAGE_SIZE);
                next = imagePageProtection(image, to);
            }
            if (next !== protect)
            {
                break;
            }
            to += PAGE_SIZE;
        }
        return answer(out, page, image.base, IMAGE_ALLOCATION_PROTECT, to - page,
            MEM_COMMIT, protect, MEM_IMAGE);
    };

    /**
     * A protection the program gives committed pages itself: one that refuses a read is
     * told, as the program means to be. A stack's guard page is the system's, and told not.
     *
     * @param {number} protection
     */
    const chosen = protection=>{
        if ((protection & 0xff) === PAGE_NOACCESS || (protection & PAGE_GUARD) !== 0)
        {
            host.readsDenied?.();
        }
    };
    /** @param {number} from @param {number} to */
    const closePages = (from, to)=>host.pageAccess?.(from, to - from, false);

    /**
     * Opens what of [from, to) of a reservation the program may touch -- its
     * committed pages not protected PAGE_NOACCESS -- and closes the rest, where
     * the processor faults a closed page (`pageAccess`).
     *
     * @param {number} reservation @param {number} from @param {number} to
     */
    const settleAccess = (reservation, from, to)=>{
        if (!host.pageAccess?.(from, 0, false) || to <= from)
        {
            return;
        }
        host.pageAccess(from, to - from, false);
        for (const range of committed.get(reservation) ?? [])
        {
            const start = Math.max(range.from, from);
            const end = Math.min(range.to, to);
            if (start < end)
            {
                host.pageAccess(start, end - start, true);
            }
        }
        unreadable.get(reservation)?.visit(from, to, closePages);
    };

    /**
     * Notes the protection [from, to) of a reservation was given: PAGE_NOACCESS
     * and PAGE_GUARD close the pages, anything else leaves them to their commit.
     *
     * @param {number} reservation @param {number} from @param {number} to
     * @param {number} protection
     */
    const noteProtection = (reservation, from, to, protection)=>{
        protections.get(reservation)?.pages.set(from, to, protection);
        let pages = unreadable.get(reservation);
        if ((protection & 0xff) === PAGE_NOACCESS || (protection & PAGE_GUARD) !== 0)
        {
            if (!pages)
            {
                pages = createPageRuns();
                unreadable.set(reservation, pages);
            }
            pages.set(from, to, true);
            return;
        }
        pages?.clear(from, to);
    };

    /**
     * The reservations made with MEM_WRITE_WATCH, by base: the engine's watch
     * over its pages (`watchWrites`), made with the reservation, as Windows
     * tracks writes from it on, and the pages it found written that no reset
     * has taken since; null where the engine cannot tell writes, and then
     * every committed page is told.
     *
     * @type {Map<number, { watch: { take: (address: number, length: number) => number[] }
     *     | null, written: Set<number> }>}
     */
    const watched = new Map();

    /**
     * The written pages of a watched reservation's range brought up to date,
     * or null where writes are not tracked.
     *
     * @param {{ address: number, capacity: number }} block
     * @param {number} address @param {number} end
     */
    const writesIn = (block, address, end)=>{
        const state = /** @type {NonNullable<ReturnType<typeof watched.get>>} */ (
            watched.get(block.address));
        if (state.watch === null)
        {
            return null;
        }
        for (const page of state.watch.take(address, end - address))
        {
            state.written.add(page);
        }
        return state.written;
    };

    /**
     * The watched reservation a range lies wholly inside, or null.
     *
     * @param {number} address @param {number} size
     */
    const watchedRegion = (address, size)=>{
        const block = size === 0 ? null : allocator.blockContaining(address);
        return block && block.owner === VIRTUAL && watched.has(block.address)
            && address + size <= block.address + block.capacity ? block : null;
    };

    /**
     * Whether the guest may be given the pages [from, to): its memory made to hold
     * them and they taken from the machine's (`back`). A commit with no room is
     * refused before anything of it is made, as at Windows's commit limit, once what the heaps
     * keep for their next blocks is given back.
     *
     * @param {number} from @param {number} to
     * @param {number[]} [given]  filled with the spans of frames given for it now
     */
    const roomTo = (from, to, given)=>{
        if (host.back?.(from, to, 'virtual', given) !== false)
        {
            return true;
        }
        allocator.giveBackKept?.();
        return host.back?.(from, to, 'virtual', given) !== false;
    };

    /**
     * Gives back the frames of a reservation at [base, end) about [from, to) that
     * hold no page it still commits (`unback`): what a decommit leaves.
     *
     * @param {number} base @param {number} end @param {number} from @param {number} to
     */
    const unbackDecommitted = (base, end, from, to)=>{
        const ranges = committed.get(base) ?? [];
        const first = Math.max(Math.floor(from / FRAME), Math.ceil(base / FRAME));
        const last = Math.min(Math.ceil(to / FRAME), Math.floor(end / FRAME));
        for (let frame = first * FRAME; frame < last * FRAME; frame += FRAME)
        {
            if (!ranges.some(range=>range.from < frame + FRAME && range.to > frame))
            {
                host.unback?.(frame, frame + FRAME, 'decommit');
            }
        }
    };

    /**
     * A commit refused for want of memory: the code Windows gives at its commit
     * limit, and why.
     *
     * @param {number} bytes @param {number} at
     * @returns {0}
     */
    const noRoom = (bytes, at)=>{
        host.setLastError(ERROR_COMMITMENT_LIMIT);
        host.divergence?.('VirtualAlloc', `a commit of ${bytes} bytes at`
            + ` 0x${(at >>> 0).toString(16)} refused: the machine memory has no room for it`);
        return 0;
    };

    /**
     * Marks [from, to) of a reservation committed or not.
     *
     * @param {number} reservation @param {number} from @param {number} to
     * @param {boolean} on
     */
    const markCommitted = (reservation, from, to, on)=>{
        // A commit is memory the guest is given: the guest's memory grows to
        // hold it (`reach`), where its reservation did not.
        if (on && !roomTo(from, to))
        {
            host.divergence?.('VirtualAlloc', 'a commit up to 0x' + to.toString(16)
                + ' past the memory the browser would give', 'loss');
        }
        /** @type {{ from: number, to: number }[]} */
        const kept = [];
        let start = from;
        let end = to;
        for (const range of committed.get(reservation) ?? [])
        {
            if (range.to < from || range.from > to)
            {
                kept.push(range);
                continue;
            }
            if (on)
            {
                start = Math.min(start, range.from);
                end = Math.max(end, range.to);
                continue;
            }
            if (range.from < from)
            {
                kept.push({ from: range.from, to: from });
            }
            if (range.to > to)
            {
                kept.push({ from: to, to: range.to });
            }
        }
        if (on)
        {
            kept.push({ from: start, to: end });
        }
        committed.set(reservation, kept.sort((a, b)=>a.from - b.from));
    };

    /**
     * Notes [from, to) of a reservation as given back.
     *
     * @param {number} reservation @param {number} from @param {number} to
     */
    const giveBack = (reservation, from, to)=>{
        let merged = { from, to };
        const kept = [];
        for (const range of decommitted.get(reservation) ?? [])
        {
            if (range.to < merged.from || range.from > merged.to)
            {
                kept.push(range);
            }
            else
            {
                merged = {
                    from: Math.min(range.from, merged.from), to: Math.max(range.to, merged.to),
                };
            }
        }
        kept.push(merged);
        decommitted.set(reservation, kept);
    };

    /**
     * Commits [from, to) of a reservation: whatever of it was given back is
     * zeroed and is no longer noted, and the rest is left as it is.
     *
     * @param {number} reservation @param {number} from @param {number} to
     */
    const takeBack = (reservation, from, to)=>{
        const given = decommitted.get(reservation);
        if (!given)
        {
            return;
        }
        const kept = [];
        for (const range of given)
        {
            const start = Math.max(range.from, from);
            const end = Math.min(range.to, to);
            if (start >= end)
            {
                kept.push(range);
                continue;
            }
            zeroOld(start, end);
            if (range.from < start)
            {
                kept.push({ from: range.from, to: start });
            }
            if (end < range.to)
            {
                kept.push({ from: end, to: range.to });
            }
        }
        if (kept.length > 0)
        {
            decommitted.set(reservation, kept);
        }
        else
        {
            decommitted.delete(reservation);
        }
    };

    /**
     * What a page outside every reservation, view and image has before VirtualProtect changes it.
     *
     * @param {HeapBlock | null} block @param {number} page
     */
    const ownProtection = (block, page)=>{
        const inArena = page >= host.arena.base && page < host.arena.base + host.arena.size;
        return block?.owner === CODE || !inArena ? PAGE_EXECUTE_READWRITE
            : heapPages.get(page) ?? PAGE_READWRITE;
    };
    /** What VirtualProtect gave pages of the heap, for as long as they are its. */
    const heapPages = createPageRuns();

    /**
     * What VirtualQuery says about a page of the arena, as its seven fields in
     * order: base, allocation base, allocation protection, size, state,
     * protection, type.
     *
     * @template T
     * @param {number} page @param {number} arenaEnd
     * @param {RegionAnswer<T>} answer @param {any} out @param {number} until
     * @returns {T}
     */
    const arenaAnswer = (page, arenaEnd, answer, out, until)=>{
        const block = allocator.blockContaining(page);
        // A stack among the program's blocks is an allocation of its own, read and written, as one
        // of the first threads' is: a collector finds its ends by that (libgc of an old Mono), and
        // looked through none of it where it read as the heap's.
        if (block && (block.owner === TABLES || block.owner === STACKS))
        {
            return answer(out, page, block.address, PAGE_READWRITE,
                block.address + block.capacity - page, MEM_COMMIT, PAGE_READWRITE, MEM_PRIVATE);
        }
        if (block && block.owner === VIRTUAL)
        {
            const end = block.address + block.capacity;
            const ranges = committed.get(block.address);
            const kept = protections.get(block.address);
            const allocation = kept?.allocation ?? PAGE_EXECUTE_READWRITE;
            let limit = end;
            if (ranges)
            {
                for (const range of ranges)
                {
                    if (range.from > page)
                    {
                        limit = Math.min(range.from, end);
                        break;
                    }
                    if (page < range.to)
                    {
                        const protection = kept?.pages.get(page) ?? allocation;
                        const runEnd = Math.min(range.to, end);
                        const to = kept?.pages.extent(page, runEnd, allocation) ?? runEnd;
                        return answer(out, page, block.address, allocation, to - page,
                            MEM_COMMIT, protection, MEM_PRIVATE);
                    }
                }
            }
            return answer(out, page, block.address, allocation, limit - page,
                MEM_RESERVE, 0, MEM_PRIVATE);
        }
        const { base } = host.arena;
        const free = freeRunEnd(allocator, page, base, arenaEnd);
        if (free !== 0)
        {
            return answer(out, page, 0, 0, free - page, MEM_FREE, PAGE_NOACCESS, 0);
        }
        if (block?.owner === CODE)
        {
            return answer(out, page, block.address, PAGE_EXECUTE_READWRITE,
                block.address + block.capacity - page, MEM_COMMIT, PAGE_EXECUTE_READWRITE,
                MEM_PRIVATE);
        }
        // A heap's pages are data, as Windows' are, till VirtualProtect gives them another.
        const end = heapRunEnd(allocator, page, base, arenaEnd, isApart, until);
        return answer(out, page, base, PAGE_READWRITE,
            heapPages.extent(page, end, PAGE_READWRITE) - page, MEM_COMMIT,
            heapPages.get(page) ?? PAGE_READWRITE, MEM_PRIVATE);
    };

    /**
     * VirtualQuery's MEMORY_BASIC_INFORMATION for an address below the top of
     * the user's space, as its seven fields in order. A run walked page by page (a view's, an
     * image's, the heap's) is told no further than `until`: who asks of a few bytes walks no
     * whole view.
     *
     * @template T
     * @param {number} at
     * @param {RegionAnswer<T>} answer @param {any} out @param {number} [until]
     * @returns {T}
     */
    const regionAnswer = (at, answer, out = 0, until = Infinity)=>{
        // Not masked: a 64-bit process's address runs past 32 bits.
        const page = at - at % PAGE_SIZE;
        const arenaEnd = host.arena.base + host.arena.size;
        const inArena = page >= host.arena.base && page < arenaEnd;
        // A region of the engine's may be a few bytes of a page: the page is its, whole, as
        // Windows gives whole pages. Told its bytes, a walk by RegionSize stood on it for ever.
        const region = inArena ? null : host.regionAt?.(at) ?? host.regionAt?.(page) ?? null;
        const toEnd = region ? roundUp(region.base + region.size, PAGE_SIZE) - page : 0;
        // A view is a region of its own, its pages rounded up from its
        // length: a program that opens a section another made learns the
        // section's size from its view's RegionSize.
        const view = host.viewAt?.(at) ?? null;
        if (view)
        {
            // Each page has the protection the view, or an image's section,
            // was mapped with until VirtualProtect gives it another; a run is
            // the pages that share one, as Windows answers a view.
            const end = Math.min(roundUp(view.base + view.length, PAGE_SIZE), until);
            // The writes found are taken only where they can change the
            // answer: through a copy-on-write run, in doubling steps ahead of
            // it (twice its pages at most), and at a copy-on-write page that
            // ends any other run, which a write turns into one of its own. A
            // look never touches the rest of the view.
            let taken = page + PAGE_SIZE;
            takeCopies(view, page, taken);
            const protection = viewPageProtection(view, page);
            const copying = copyOnWrite(protection);
            let to = page + PAGE_SIZE;
            while (to < end)
            {
                if (copying && to >= taken)
                {
                    const ahead = Math.min(end, to + Math.max(PAGE_SIZE, to - page));
                    takeCopies(view, taken, ahead);
                    taken = ahead;
                }
                let next = viewPageProtection(view, to);
                if (next !== protection && !copying && copyOnWrite(next))
                {
                    takeCopies(view, to, to + PAGE_SIZE);
                    next = viewPageProtection(view, to);
                }
                if (next !== protection)
                {
                    break;
                }
                to += PAGE_SIZE;
            }
            return answer(out, page, view.base, view.sections ? PAGE_EXECUTE_WRITECOPY
                : view.protect ?? (view.writable ? PAGE_READWRITE_VIEW : PAGE_READONLY_VIEW),
            to - page, MEM_COMMIT, protection, view.sections ? MEM_IMAGE : MEM_MAPPED);
        }
        const image = imageAt(page);
        if (image)
        {
            return imageAnswer(image, page, answer, out, until);
        }
        if (inArena)
        {
            return arenaAnswer(page, arenaEnd, answer, out, until);
        }
        if (region && region.kind === 'reserved')
        {
            // Kept from everything (an image's low dword span, past 4 GiB): reserved,
            // nothing the program may touch.
            return answer(out, page, region.base, PAGE_NOACCESS, toEnd,
                MEM_RESERVE, 0, MEM_PRIVATE);
        }
        if (region && region.kind === 'image')
        {
            return answer(out, page, region.base, PAGE_EXECUTE_READWRITE, toEnd, MEM_COMMIT,
                PAGE_EXECUTE_READWRITE, MEM_IMAGE);
        }
        if (region)
        {
            // A stack is data: a collector looks for its bottom by PAGE_READWRITE, and found
            // none it scans nothing of it.
            const protection = region.kind === 'stack' ? PAGE_READWRITE : PAGE_EXECUTE_READWRITE;
            return answer(out, page, region.base, protection, toEnd, MEM_COMMIT, protection,
                MEM_PRIVATE);
        }
        const next = host.nextRegionAfter ? host.nextRegionAfter(at) : null;
        let limit = next ? next.base : spaceTop();
        if (host.arena.base > at && host.arena.base < limit)
        {
            limit = host.arena.base;
        }
        return answer(out, page, page, PAGE_NOACCESS, limit - page, MEM_RESERVE, 0, MEM_PRIVATE);
    };
    /** `committedTo`'s, for one question at a time. */
    const pageRun = createPageRun();
    /** Whether every page of [from, to) is committed. @param {number} from @param {number} to */
    const committedTo = (from, to)=>{
        for (let page = from; page < to; page = pageRun[PageRun.END])
        {
            if (page >= spaceTop())
            {
                return false;
            }
            regionAnswer(page, pageState, pageRun, to);
            if (pageRun[PageRun.STATE] !== MEM_COMMIT)
            {
                return false;
            }
        }
        return true;
    };
    /** Whether a range is not whole pages. @param {number} address @param {number} size */
    const pageOffset = (address, size)=>address % PAGE_SIZE !== 0
        || sizeOf(size) % PAGE_SIZE !== 0;
    /**
     * The program's word about a committed range said to the memory (`hint`): its
     * DWORD answer, ERROR_INVALID_PARAMETER where the range is empty or not committed,
     * ERROR_BUSY where a reclaim found contents gone.
     *
     * @param {'discard' | 'offer' | 'reclaim'} kind @param {number} address @param {number} size
     */
    const hinted = (kind, address, size)=>{
        const at = wholeAddress(address);
        const bytes = sizeOf(size);
        // Committed to its end: past it another's pages would lose what they hold.
        if (bytes === 0 || !committedTo(at, at + bytes))
        {
            return ERROR_INVALID_PARAMETER;
        }
        return host.hint?.(kind, at, at + bytes) === false ? ERROR_BUSY : ERROR_SUCCESS;
    };

    /**
     * The block at `address`, but only if it belongs to `heap`. Windows leaves
     * a cross-heap free undefined; refusing it turns a bug that would otherwise
     * surface as unrelated corruption into a FALSE the caller can see.
     *
     * @param {number} heap @param {number} address
     */
    const blockOf = (heap, address)=>{
        const block = allocator.block(address);
        return block && block.owner === heap ? block : null;
    };

    /**
     * A block given a new size, where it is if it fits and elsewhere if it may
     * move. The address it ends up at, or 0 with the block left exactly as it
     * was: callers written as `p = realloc(p, n)` leak on failure, but callers
     * written correctly still own their data.
     *
     * @param {{ address: number, size: number, owner: any }} block
     * @param {number} wanted
     * @param {{ zeroTail: boolean, mayMove: boolean }} how
     */
    const reallocate = (block, wanted, { zeroTail, mayMove })=>{
        const { address, size: previous } = block;
        if (allocator.resize(address, wanted))
        {
            if (zeroTail && wanted > previous)
            {
                zero(address + previous, zeroedTo(wanted, guest.pointerSize) - previous);
            }
            return address;
        }
        if (!mayMove)
        {
            return 0;
        }
        const moved = allocator.allocate(wanted, { owner: block.owner });
        if (moved === 0)
        {
            return 0;
        }
        const kept = Math.min(previous, wanted);
        guest.copy(moved, address, kept);
        if (zeroTail && wanted > kept)
        {
            zero(moved + kept, zeroedTo(wanted, guest.pointerSize) - kept);
        }
        allocator.free(address);
        return moved;
    };

    /**
     * The heap user value and flags of the blocks that carry them
     * (RtlSetUserValueHeap, a moveable handle's block), by address; a block
     * freed through the host loses them.
     *
     * @type {Map<number, { value: number, flags: number }>}
     */
    const userInfo = new Map();

    /**
     * Each heap's blocks by address as its HeapWalk began.
     *
     * @type {Map<number, number[]>}
     */
    const walks = new Map();
    /** @param {number} x @param {number} y */
    const byAddress = (x, y)=>x - y;
    /**
     * PROCESS_HEAP_ENTRY has a pointer, a DWORD, two bytes and flags,
     * then the region or block union. Its largest arm is two DWORDs
     * followed by two pointers.
     *
     * @param {number} at @param {number} data @param {number} size
     * @param {number} overhead @param {number} flags
     */
    const writeEntry = (at, data, size, overhead, flags)=>{
        host.assertWrite?.(at, 16 + 3 * word);
        guest.setPtr(at, data);
        guest.set32(at + word, size);
        guest.set8(at + word + 4, overhead);
        guest.set8(at + word + 5, 0);
        guest.set16(at + word + 6, flags);
        return at + word + 8;
    };

    const globals = createGlobalMemory({
        guest,
        allocate: bytes=>allocator.allocate(bytes, { owner: processHeap }),
        free: address=>{
            userInfo.delete(address);
            return allocator.free(address);
        },
        block: address=>allocator.block(address),
        readable: address=>{
            if (address >= spaceTop())
            {
                return false;
            }
            return regionAnswer(address, isReadable);
        },
        reallocate: (block, wanted, how)=>{
            const moved = reallocate(block, wanted, how);
            const info = userInfo.get(block.address);
            if (moved !== 0 && moved !== block.address && info)
            {
                userInfo.delete(block.address);
                userInfo.set(moved, info);
            }
            return moved;
        },
        zero: (address, length)=>zeroHandedOver(address, length),
        setLastError: code=>host.setLastError(code),
        userInfo,
        pointerSize: host.pointerSize === 8 ? 8 : 4,
    });

    /**
     * The guest's routines, placed once on the first bind of any of them: each
     * falls back to its export's handler through a trap of its own.
     *
     * @type {Record<'alloc' | 'free' | 'size' | 'reAlloc' | 'globalAlloc' | 'globalFree', number>
     *     | null}
     */
    let routines = null;
    /** @param {import('./sync.js').GuestBuilder} builder */
    const placedRoutines = builder=>{
        if (routines)
        {
            return routines;
        }
        const small = /** @type {NonNullable<typeof guestHeap>} */ (guestHeap);
        const placement = small.placement();
        /**
         * @param {string} label
         * @param {'HeapAlloc' | 'HeapFree' | 'HeapSize' | 'HeapReAlloc' | 'GlobalAlloc'
         *     | 'GlobalFree'} name
         * @param {(p: import('./guest-heap.js').Placement, at: number, trap: number)
         *     => Uint8Array} code
         */
        const place = (label, name, code)=>{
            const trap = builder.register(label, {
                ...table[name],
                handler: handedOver(name),
            });
            if (placement === null || !host.allocateCode)
            {
                return trap;
            }
            // Sized by a throwaway rendering: the bytes depend on where they
            // land only through the jump to the trap.
            const at = host.allocateCode(code(placement, 0, trap).length);
            guest.setBytes(at, code(placement, at, trap));
            return at;
        };
        const alloc = place('<heap-alloc>', 'HeapAlloc', beforeLong(heapAllocCode, 'longAlloc'));
        const free = place('<heap-free>', 'HeapFree', beforeLong(heapFreeCode, 'longFree'));
        routines = {
            alloc,
            free,
            size: place('<heap-size>', 'HeapSize', beforeLong(heapSizeCode, 'longSize')),
            reAlloc: place('<heap-realloc>', 'HeapReAlloc',
                beforeLong(heapReAllocCode, 'longReAlloc')),
            // The global family over the same routines, on the process heap.
            globalAlloc: place('KERNEL32.dll!GlobalAlloc', 'GlobalAlloc',
                (_, at, trap)=>globalAllocCode(at, trap, processHeap, alloc)),
            globalFree: place('KERNEL32.dll!GlobalFree', 'GlobalFree',
                (_, at, trap)=>globalFreeCode(at, trap, processHeap, free)),
        };
        return routines;
    };
    /**
     * The same routines in x86-64 (`guest-heap-long.js`) for a 64-bit
     * process, each placed with its module by the loader: the export each
     * hands over to, and the routine over the tables' placement.
     *
     * @type {Record<'alloc' | 'free' | 'size' | 'reAlloc' | 'globalAlloc' | 'globalFree',
     *     ['HeapAlloc' | 'HeapFree' | 'HeapSize' | 'HeapReAlloc' | 'GlobalAlloc' | 'GlobalFree',
     *     (p: import('./guest-heap.js').Placement, heap: number)
     *         => import('./guest-heap-long.js').LongRoutine]>}
     */
    const longRoutines = {
        alloc: ['HeapAlloc', longAfter(heapAllocLongCode, 'longAlloc')],
        free: ['HeapFree', longAfter(heapFreeLongCode, 'longFree')],
        size: ['HeapSize', longAfter(heapSizeLongCode, 'longSize')],
        reAlloc: ['HeapReAlloc', longAfter(heapReAllocLongCode, 'longReAlloc')],
        globalAlloc: ['GlobalAlloc', globalAllocLongCode],
        globalFree: ['GlobalFree', globalFreeLongCode],
    };
    /** By the export, why its guest routine hands a call over (`heap-handed.js`).
     * @type {Record<string, [number, (args: number[]) => number]>} */
    const reasons = guestHeap && host.handed ? {
        HeapAlloc: [CALL.HEAP_ALLOC, ([of, flags, bytes])=>
            guestHeap.whyHanded(false, of >>> 0, flags, bytes)],
        HeapFree: [CALL.HEAP_FREE, ([of, flags, block])=>
            guestHeap.whyHanded(true, of >>> 0, flags, wholeAddress(block))],
        HeapReAlloc: [CALL.HEAP_REALLOC, ([of, , block, bytes])=>
            guestHeap.whyResized(of >>> 0, wholeAddress(block), bytes)],
    } : {};
    /** An export's handler as its guest routine hands over to it. @param {keyof typeof table} name
     * @returns {(args: number[]) => any} */
    const handedOver = name=>{
        const { handler } = /** @type {any} */ (table)[name];
        const reason = reasons[name];
        return reason && guestHeap && host.handed
            ? countedCall(handler, reason[0], reason[1], guestHeap, host.handed) : handler;
    };
    /**
     * An export's guest routine where the small blocks are the guest's, and
     * its x86-64 for a 64-bit process.
     *
     * @param {'alloc' | 'free' | 'size' | 'reAlloc' | 'globalAlloc' | 'globalFree'} which
     */
    const routine = which=>(guestHeap && host.allocateCode
        ? {
            /** @param {import('./sync.js').GuestBuilder} builder */
            guest: builder=>placedRoutines(builder)[which],
            /** @param {import('./guest-heap-long.js').LongBuilder} builder */
            long: builder=>{
                const [name, make] = longRoutines[which];
                const placement = guestHeap.placement();
                // The trap is the export's as the bridge reads it: its shape the
                // signature's (`shapeOf`), an address answered widened with zeros.
                return bindLong(builder, placement === null ? null : make(placement, processHeap), {
                    ...shapeOf(/** @type {Record<string, any>} */ (table)[name]),
                    handler: handedOver(name),
                });
            },
        }
        : {});

    /**
     * A reservation of exactly this span at its start, committed whole when
     * the type asks; false where any of it is taken, null where it was free and
     * the machine has no memory for the commit.
     *
     * @param {number} start @param {number} span @param {number} kind
     * @param {number} protection
     * @returns {boolean | null}
     */
    const reserveAt = (start, span, kind, protection)=>{
        if (!allocator.allocateAt(start, span, { owner: VIRTUAL, reserving: true }))
        {
            return false;
        }
        newFrames.length = 0;
        if ((kind & MEM_COMMIT) !== 0 && !roomTo(start, start + span, newFrames))
        {
            allocator.free(start);
            return null;
        }
        decommitted.delete(start);
        committed.set(start, []);
        unreadable.delete(start);
        protections.set(start, { allocation: protection, pages: createPageRuns() });
        // Committed with it, the whole of what was reserved: from the
        // granule's start, which is the address answered, not from the page
        // asked for -- a program writes from the base it was handed (Wine's
        // virtual_alloc maps the one range both ways).
        if ((kind & MEM_COMMIT) !== 0)
        {
            markCommitted(start, start, start + span, true);
            noteProtection(start, start, start + span, protection);
        }
        if ((kind & MEM_WRITE_WATCH) !== 0)
        {
            watched.set(start, { watch: host.watchWrites?.(start, span) ?? null,
                written: new Set() });
        }
        handOverReservation(start, span, (kind & MEM_COMMIT) !== 0);
        settleAccess(start, start, start + span);
        return true;
    };

    /**
     * Gives [from, to) of a view of a section `protection`, as VirtualProtect
     * does: within the view, and no access the view was not mapped with (an
     * image's writes its own copies, `imageWriteCopy`), else
     * ERROR_INVALID_PARAMETER; the old protection of the first page written to
     * `oldProtect`, a PAGE_NOACCESS page closed to the processor and any
     * other open.
     *
     * @param {ViewRegion} view
     * @param {number} from @param {number} to @param {number} protection
     * @param {number} oldProtect
     * @returns {boolean}
     */
    const protectView = (view, from, to, protection, oldProtect)=>{
        const end = roundUp(to, PAGE_SIZE);
        const given = view.sections ? imageWriteCopy(protection) : protection;
        const allocation = view.sections ? PAGE_EXECUTE_WRITECOPY
            : view.protect ?? PAGE_READWRITE_VIEW;
        if (end > view.base + roundUp(view.length, PAGE_SIZE) || !imageProtection(protection)
            || !protectionWithin(allocation, given))
        {
            host.setLastError(ERROR_INVALID_PARAMETER);
            return false;
        }
        if (copyOnWrite(given) && view.prepareCopy && !view.prepareCopy(from, end))
        {
            host.setLastError(ERROR_NOT_ENOUGH_MEMORY);
            return false;
        }
        takeCopies(view, from, end);
        guest.set32(oldProtect, viewPageProtection(view, from));
        settleView(view, from, end, given);
        return true;
    };

    /**
     * VirtualAlloc's MEM_COMMIT over a view: its pages are committed already.
     * A view of a file or an image takes none (ERROR_ACCESS_DENIED); a
     * page-file section's view takes a protection within the view's, which
     * its pages then have, and refuses one past it (ERROR_INVALID_PARAMETER).
     *
     * @param {ViewRegion} view
     * @param {number} from @param {number} to @param {number} protection
     * @returns {boolean}
     */
    const commitView = (view, from, to, protection)=>{
        const end = roundUp(to, PAGE_SIZE);
        if (end > view.base + roundUp(view.length, PAGE_SIZE))
        {
            host.setLastError(ERROR_INVALID_ADDRESS);
            return false;
        }
        if (!view.anonymous || view.sections)
        {
            host.setLastError(ERROR_ACCESS_DENIED);
            return false;
        }
        if (!imageProtection(protection)
            || !protectionWithin(view.protect ?? PAGE_READWRITE_VIEW, protection))
        {
            host.setLastError(ERROR_INVALID_PARAMETER);
            return false;
        }
        if (copyOnWrite(protection) && view.prepareCopy && !view.prepareCopy(from, end))
        {
            host.setLastError(ERROR_NOT_ENOUGH_MEMORY);
            return false;
        }
        settleView(view, from, end, protection);
        return true;
    };

    /**
     * @param {ViewRegion} view
     * @param {number} from @param {number} end @param {number} protection
     */
    const settleView = (view, from, end, protection)=>{
        // What was written under the old protection is settled first: a write
        // the new one follows is the only one it sees.
        takeCopies(view, from, end);
        // A page already copied is the process's own: asked to be
        // copy-on-write again, it is read-write, as Windows answers it.
        const copied = view.copies?.copied;
        for (let page = from; page < end; page += PAGE_SIZE)
        {
            view.pages?.set(page, copied?.has(page) ? writtenCopy(protection) : protection);
        }
        if (copyOnWrite(protection) && view.copies && view.copies.watch === undefined)
        {
            view.copies.watch = host.watchWrites?.(view.base, roundUp(view.length, PAGE_SIZE))
                ?? null;
        }
        chosen(protection & 0xff);
        host.pageAccess?.(from, end - from, (protection & 0xff) !== PAGE_NOACCESS);
    };

    /**
     * The copy-on-write pages of a view written since the last look become
     * the process's own copies, read-write (`writtenCopy`), as the first write
     * to one does on Windows. The engine marks a page at its first store
     * after the watch armed it, by the page check every store makes anyway,
     * so an ordinary page pays nothing and a watched one once
     * (`watchWrites`); the look is made where a protection is read.
     *
     * Only [from, to) is looked at: a page past it keeps its mark for a
     * later look.
     *
     * @param {ViewRegion} view
     * @param {number} from @param {number} to
     */
    const takeCopies = (view, from, to)=>{
        const copies = view.copies;
        if (!copies?.watch || to <= from)
        {
            return;
        }
        for (const number of copies.watch.take(from, to - from))
        {
            const page = number * PAGE_SIZE;
            const now = viewPageProtection(view, page);
            if (copyOnWrite(now))
            {
                view.pages?.set(page, writtenCopy(now));
                (copies.copied ??= new Set()).add(page);
            }
        }
    };

    /**
     * The touch of a guard page: a committed page of a reservation carrying
     * PAGE_GUARD loses it, and with it the processor's refusal, as the first
     * touch of one does on Windows. False for a page with no guard.
     *
     * @param {number} address
     * @returns {boolean}
     */
    const touchGuard = address=>{
        const page = roundDown(address, PAGE_SIZE);
        const block = allocator.blockContaining(page);
        const protection = block?.owner === VIRTUAL
            ? protections.get(block.address)?.pages.get(page) : undefined;
        if (!block || protection === undefined || (protection & PAGE_GUARD) === 0
                || !(committed.get(block.address) ?? [])
                    .some(range=>range.from <= page && range.to > page))
        {
            return false;
        }
        noteProtection(block.address, page, page + PAGE_SIZE, protection & ~PAGE_GUARD);
        settleAccess(block.address, page, page + PAGE_SIZE);
        return true;
    };

    /**
     * A reservation in the lowest free room between two bounds; 0 where there is none.
     *
     * @param {number} span
     * @param {{ alignment: number, lowest: number, highest: number }} where
     * @returns {number}
     */
    const reserveWithin = (span, { alignment, lowest, highest })=>{
        const unit = Math.max(ALLOCATION_GRANULARITY, alignment);
        /** @type {{ base: number, size: number }[]} */
        const spans = allocator.freeSpans();
        const at = spans
            .map(free=>({ start: roundUp(Math.max(free.base, lowest), unit),
                end: Math.min(free.base + free.size, highest + 1) }))
            .filter(({ start, end })=>start + span <= end)
            .reduce((least, { start })=>Math.min(least, start), Infinity);
        return at !== Infinity
            && allocator.allocateAt(at, span, { owner: VIRTUAL, reserving: true }) ? at : 0;
    };

    /**
     * VirtualAlloc's body, and VirtualAlloc2's: `where` is the address
     * requirements of a new reservation -- an alignment past the allocation
     * granularity, and the lowest and highest address it may take -- or null.
     *
     * @param {number} pointer @param {number} bytes @param {number} type
     * @param {number} protect
     * @param {{ alignment: number, lowest: number, highest: number } | null} where
     * @returns {number}
     */
    const virtualAlloc = (pointer, bytes, type, protect, where)=>{
        const kind = type >>> 0;
        const size = sizeOf(bytes);
        const requested = wholeAddress(pointer);
        const protection = wholeAddress(protect);
        const acting = kind & (MEM_COMMIT | MEM_RESERVE | MEM_RESET);
        const view = (acting === MEM_COMMIT || acting === MEM_RESET) && requested !== 0
            && size !== 0 ? host.viewAt?.(requested) ?? null : null;
        if (view)
        {
            // A view's pages are committed already (`commitView`); a reset
            // of them changes nothing a program sees, as of private pages.
            const first = roundDown(requested, PAGE_SIZE);
            return acting === MEM_RESET || commitView(view, first, requested + size, protection)
                ? first : 0;
        }
        // A protection is asked of a reservation as of a commit, and a reset
        // takes any: it changes none.
        if ((kind & ~ALLOCATION_TYPES) !== 0 || acting === 0
                || ((kind & MEM_RESET) !== 0 && acting !== MEM_RESET) || size === 0
                || (acting !== MEM_RESET && !privateProtection(protection)))
        {
            host.setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }
        const rounded = roundUp(size, PAGE_SIZE);

        if (requested !== 0 && (kind & MEM_RESERVE) !== 0)
        {
            // A reservation begins on an allocation granule, the
            // address rounded down to one, and runs to the end of the
            // page the last byte asked for is in. Whatever of that is
            // already taken -- another reservation, or anything else
            // -- refuses the whole of it: a reservation is never
            // made around something that is in its way.
            const start = roundDown(requested, ALLOCATION_GRANULARITY);
            const span = roundUp(requested + size - start, PAGE_SIZE);
            // Past the end of user address space Windows refuses the
            // reservation as an invalid parameter, as it does here: no
            // divergence, the program is asking where nothing can be.
            if (start + span > spaceTop())
            {
                host.setLastError(ERROR_INVALID_PARAMETER);
                return 0;
            }
            const made = reserveAt(start, span, kind, protection);
            if (made === null)
            {
                return noRoom(span, start);
            }
            if (!made)
            {
                host.setLastError(ERROR_INVALID_ADDRESS);
                host.divergence?.('VirtualAlloc', `reservation of ${span} bytes at 0x${
                    start.toString(16)} refused: ${allocator.blockContaining(start)
                        ?? allocator.blockContaining(start + span - 1)
                    ? 'something is already there' : 'not free in the arena'}`);
                return 0;
            }
            return start;
        }

        if (requested !== 0)
        {
            // Reserve-then-commit is a common two-step, and the second
            // step names a page rather than the reservation: a program
            // reserves a span and commits pages inside it one at a
            // time as it grows into them, so every commit after the
            // first arrives with an interior address. Looking the
            // address up as the *start* of a block accepts only that
            // first page and refuses the rest, which a program reads
            // as having run out of memory while most of what it
            // reserved sits untouched.
            //
            // An address inside no reservation is refused: there is
            // nothing there to commit.
            //
            // The range is whole pages: from the page the address is
            // in to the end of the page the last byte is in, as
            // Windows rounds it.
            const page = roundDown(requested, PAGE_SIZE);
            const needed = roundUp(requested + size - page, PAGE_SIZE);
            const existing = allocator.blockContaining(requested);
            const offset = existing ? page - existing.address : 0;
            // A placeholder holds no pages until an allocation replaces it.
            // A loaded image's pages are its own, committed with it: a commit
            // over one is refused as over a view of a file (Wine's
            // kernel32:loader, test_Loader).
            if (acting === MEM_COMMIT && (!existing || existing.owner !== VIRTUAL)
                && imageAt(page))
            {
                host.setLastError(ERROR_ACCESS_DENIED);
                return 0;
            }
            if (!existing || existing.owner !== VIRTUAL || placeholders.has(existing.address)
                    || existing.capacity - offset < needed)
            {
                host.setLastError(ERROR_INVALID_ADDRESS);
                host.divergence?.('VirtualAlloc', `${acting === MEM_RESET
                    ? 'reset' : 'commit'} of ${size} bytes at 0x${
                    requested.toString(16)} refused: ${existing
                    ? `the reservation at 0x${existing.address.toString(16)} holds ${
                        existing.capacity} bytes, ${existing.owner === VIRTUAL
                        ? 'virtual' : 'not virtual'}`
                    : 'no reservation there'}`);
                return 0;
            }
            if (acting === MEM_RESET)
            {
                // The contents are undefined from now on: the whole frames under
                // the pages let them go with nothing written, the rest keep theirs.
                host.hint?.('discard', page, page + needed);
                return page;
            }
            // Committing inside a reservation writes nothing.
            //
            // A page of a reservation the program has not committed
            // yet reads as zero already -- the reservation was handed
            // over that way below, and the program cannot have written
            // where it had not committed -- so the zeroes Windows
            // promises are there without anyone putting them there.
            // What is not free is a page the program gave back: that
            // one it did write, and Windows would hand it over fresh.
            //
            // A page that is already committed keeps what the program
            // put in it: Windows documents committing one twice as
            // succeeding without zeroing, and an allocator that
            // commits up to its high-water mark each time it grows
            // does exactly that.
            newFrames.length = 0;
            if (!roomTo(page, page + needed, newFrames))
            {
                return noRoom(needed, page);
            }
            takeBack(existing.address, page, page + needed);
            markCommitted(existing.address, page, page + needed, true);
            noteProtection(existing.address, page, page + needed, protection);
            settleAccess(existing.address, page, page + needed);
            return page;
        }

        if (acting === MEM_RESET)
        {
            // Resetting needs pages to reset.
            host.setLastError(ERROR_INVALID_ADDRESS);
            return 0;
        }

        // A reservation is granted in whole allocation granules, as
        // Windows grants it: a program that reserves a size and commits
        // pages up to the granule's end is within its rights, and was
        // refused here as if it had left its reservation.
        const span = roundUp(size, ALLOCATION_GRANULARITY);
        /** @param {boolean} past */
        const reserve = past=>allocator.allocate(span, { owner: VIRTUAL, reserving: true,
            alignment: Math.max(ALLOCATION_GRANULARITY, where?.alignment ?? 0), past });
        // A large one past the split first, the part below kept for what every heap,
        // stack and frame comes out of (`FAR_FIRST`); one the part below has no room
        // for past it too.
        const pastFirst = span >= FAR_FIRST;
        const address = where && (where.lowest > 0 || where.highest < Infinity)
            ? reserveWithin(span, where) : reserve(pastFirst) || reserve(!pastFirst);
        newFrames.length = 0;
        if (address !== 0 && (kind & MEM_COMMIT) !== 0
            && !roomTo(address, address + rounded, newFrames))
        {
            allocator.free(address);
            return noRoom(rounded, address);
        }
        if (address === 0)
        {
            // A caller checks the return and then asks why. A zero with
            // no code behind it leaves whatever the previous call
            // happened to set, which is worse than useless.
            host.setLastError(ERROR_NOT_ENOUGH_MEMORY);
            refused('VirtualAlloc', rounded);
            return 0;
        }
        // The whole reservation reads as zero from here on, whether
        // this call commits any of it or not, and that is what lets
        // every commit inside it above cost nothing.
        //
        // Two things want it. A commit has to yield zero-filled pages,
        // which a program relies on. And a page the program reserved
        // but has not committed reads as whatever was there before --
        // on Windows touching it faults, here it yields old bytes, and
        // a stale value that happens to look like a pointer is read as
        // one, then dereferenced far from anything that would explain
        // where it came from. Where the processor faults a closed page
        // (`settleAccess`) the pages not committed fault as on Windows --
        // a program that commits a page in its own handler when it is
        // touched depends on it; elsewhere they read zero, the more
        // forgiving of the two wrong answers.
        //
        // Arena that was never handed out is zero already; only what
        // something else finished with costs a write, and what a gone process
        // left there is zeroed page by page as it is committed
        // (`handOverReservation`).
        decommitted.delete(address);
        committed.set(address, []);
        unreadable.delete(address);
        protections.set(address, { allocation: protection, pages: createPageRuns() });
        if ((kind & MEM_COMMIT) !== 0)
        {
            markCommitted(address, address, address + rounded, true);
            noteProtection(address, address, address + rounded, protection);
        }
        if ((kind & MEM_WRITE_WATCH) !== 0)
        {
            watched.set(address, { watch: host.watchWrites?.(address, span) ?? null,
                written: new Set() });
        }
        handOverReservation(address, span, (kind & MEM_COMMIT) !== 0);
        settleAccess(address, address, address + span);
        return address;
    };

    /**
     * A reservation given back to the arena, whose next owner -- a heap,
     * another reservation -- finds it open.
     *
     * @param {number} address @param {number} end
     */
    const release = (address, end)=>{
        host.pageAccess?.(address, end - address, true);
        allocator.free(address);
        decommitted.delete(address);
        committed.delete(address);
        unreadable.delete(address);
        protections.delete(address);
        watched.delete(address);
        placeholders.delete(address);
        replaced.delete(address);
    };

    /**
     * Splits a reservation at page boundaries into allocations of their own,
     * each keeping what its pages were: their commit, protections, guards,
     * write watch and contents, none of it handed over again (the allocator's
     * block is divided where it lies).
     *
     * @param {number} base @param {number[]} cuts  inside it, ascending
     */
    const splitReservation = (base, cuts)=>{
        const block = /** @type {NonNullable<ReturnType<typeof allocator.block>>} */ (
            allocator.block(base));
        const end = base + block.capacity;
        const was = {
            decommitted: decommitted.get(base) ?? [],
            committed: committed.get(base) ?? [],
            unreadable: unreadable.get(base),
            protection: protections.get(base),
            watch: watched.get(base),
        };
        const bounds = [base, ...cuts, end];
        for (let index = 1; index + 1 < bounds.length; index++)
        {
            allocator.divide(bounds[index - 1], bounds[index]);
        }
        for (let index = 0; index + 1 < bounds.length; index++)
        {
            const from = bounds[index];
            const to = bounds[index + 1];
            /** @param {{ from: number, to: number }[]} ranges */
            const cut = ranges=>ranges.filter(range=>range.from < to && range.to > from)
                .map(range=>({ from: Math.max(range.from, from), to: Math.min(range.to, to) }));
            const gone = cut(was.decommitted);
            if (gone.length > 0)
            {
                decommitted.set(from, gone);
            }
            else
            {
                decommitted.delete(from);
            }
            committed.set(from, cut(was.committed));
            const closed = was.unreadable?.cut(from, to);
            if (closed && closed.size > 0)
            {
                unreadable.set(from, closed);
            }
            else
            {
                unreadable.delete(from);
            }
            const pages = was.protection?.pages.cut(from, to) ?? createPageRuns();
            protections.set(from, { allocation: was.protection?.allocation ?? PAGE_NOACCESS,
                pages });
            if (was.watch)
            {
                watched.set(from, was.watch);
            }
        }
    };

    /**
     * MEM_RELEASE of [address, address + size) in whole pages, inside the one
     * allocation that holds it (`RELEASE_PART`): the pages are given back and
     * the allocation is what is left either side, each part its own.
     *
     * @param {number} address @param {number} size
     * @returns {number}
     */
    const releasePart = (address, size)=>{
        const block = allocator.blockContaining(address);
        const from = roundDown(address, PAGE_SIZE);
        const to = roundUp(address + size, PAGE_SIZE);
        if (!block || block.owner !== VIRTUAL || placeholders.has(block.address)
            || to > block.address + block.capacity || size === 0)
        {
            host.setLastError(ERROR_INVALID_ADDRESS);
            return 0;
        }
        const end = block.address + block.capacity;
        splitReservation(block.address, [from, to].filter(at=>at > block.address && at < end));
        release(from, to);
        return 1;
    };

    /**
     * A placeholder over exactly this span, nothing committed in it.
     *
     * @param {number} start @param {number} span
     * @returns {boolean}
     */
    const reservePlaceholder = (start, span)=>{
        if (!reserveAt(start, span, MEM_RESERVE, PAGE_NOACCESS))
        {
            return false;
        }
        placeholders.add(start);
        return true;
    };

    /**
     * The placeholder that begins at an address and is exactly so many bytes, to be replaced;
     * null for none.
     *
     * @param {number} start @param {number} bytes
     */
    const placeholderAt = (start, bytes)=>{
        const block = allocator.blockContaining(start);
        return block && placeholders.has(block.address) && block.address === start
            && roundUp(bytes, PAGE_SIZE) === block.capacity ? block : null;
    };

    /**
     * VirtualAlloc2 with a placeholder flag: a new placeholder
     * (MEM_RESERVE | MEM_RESERVE_PLACEHOLDER, PAGE_NOACCESS and nothing
     * else), or an allocation that replaces one - at its base, of exactly its
     * span, reserved and committed as VirtualAlloc would. Null for a type
     * with neither flag.
     *
     * @param {number} pointer @param {number} bytes @param {number} type
     * @param {number} protect
     * @param {{ alignment: number, lowest: number, highest: number }} where
     * @returns {number | null}
     */
    const placeholderAlloc = (pointer, bytes, type, protect, where)=>{
        const kind = type >>> 0;
        if ((kind & MEM_RESERVE_PLACEHOLDER) !== 0)
        {
            if (kind !== (MEM_RESERVE | MEM_RESERVE_PLACEHOLDER)
                || (protect >>> 0) !== PAGE_NOACCESS)
            {
                host.setLastError(ERROR_INVALID_PARAMETER);
                return 0;
            }
            const address = virtualAlloc(pointer, bytes, MEM_RESERVE, PAGE_NOACCESS, where);
            if (address !== 0)
            {
                placeholders.add(address);
            }
            return address;
        }
        if ((kind & MEM_REPLACE_PLACEHOLDER) === 0)
        {
            return null;
        }
        const rest = kind & ~MEM_REPLACE_PLACEHOLDER;
        if ((rest & MEM_RESERVE) === 0 || (rest & ~(MEM_RESERVE | MEM_COMMIT)) !== 0)
        {
            host.setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }
        const start = wholeAddress(pointer);
        const block = placeholderAt(start, sizeOf(bytes));
        if (!block)
        {
            host.setLastError(ERROR_INVALID_ADDRESS);
            return 0;
        }
        if (!privateProtection(protect >>> 0))
        {
            host.setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }
        // Exactly the placeholder's span, which a split may have left off
        // an allocation granule.
        const span = block.capacity;
        if ((rest & MEM_COMMIT) !== 0 && !roomTo(start, start + span))
        {
            // The placeholder stays: nothing of the commit was made.
            return noRoom(span, start);
        }
        release(start, start + span);
        reserveAt(start, span, rest, protect >>> 0);
        replaced.add(start);
        return start;
    };

    /**
     * VirtualFree's placeholder releases: MEM_PRESERVE_PLACEHOLDER frees an
     * allocation that replaced a placeholder back to it, whole, or splits a
     * placeholder in two or three at pages; MEM_COALESCE_PLACEHOLDERS
     * joins the neighbouring placeholders that exactly fill the range into one.
     *
     * @param {number} address @param {number} size @param {number} flag
     * @returns {number}
     */
    const placeholderFree = (address, size, flag)=>{
        const block = allocator.blockContaining(address);
        if (!block || block.owner !== VIRTUAL)
        {
            // A section's view is UnmapViewOfFile2's to give back.
            host.setLastError(block && host.viewAt?.(address)
                ? ERROR_INVALID_PARAMETER : ERROR_INVALID_ADDRESS);
            return 0;
        }
        const end = address + size;
        if (flag === MEM_COALESCE_PLACEHOLDERS)
        {
            /** @type {number[]} */
            const joined = [];
            let at = address;
            while (at < end)
            {
                const part = allocator.blockContaining(at);
                if (!part || part.address !== at || !placeholders.has(at))
                {
                    break;
                }
                joined.push(at);
                at += part.capacity;
            }
            if (at !== end || joined.length < 2)
            {
                host.setLastError(ERROR_INVALID_PARAMETER);
                return 0;
            }
            for (const part of joined)
            {
                release(part, part + /** @type {any} */ (allocator.block(part)).capacity);
            }
            reservePlaceholder(address, size);
            return 1;
        }
        if (!placeholders.has(block.address))
        {
            // Only an allocation that replaced a placeholder goes back to
            // one, and whole; any other is in the way of one.
            if (!replaced.has(block.address) || address !== block.address
                || (size !== 0 && size !== block.capacity))
            {
                host.setLastError(ERROR_INVALID_ADDRESS);
                return 0;
            }
            const span = block.capacity;
            release(address, address + span);
            reservePlaceholder(address, span);
            return 1;
        }
        const whole = block.address + block.capacity;
        if (address === block.address && end === whole)
        {
            host.setLastError(ERROR_INVALID_ADDRESS);
            return 0;
        }
        if (size === 0 || end > whole || address % PAGE_SIZE !== 0 || size % PAGE_SIZE !== 0)
        {
            host.setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }
        const base = block.address;
        release(base, whole);
        for (const [from, to] of [[base, address], [address, end], [end, whole]])
        {
            if (to > from)
            {
                reservePlaceholder(from, to - from);
            }
        }
        return 1;
    };

    /**
     * VirtualAlloc2's MEM_EXTENDED_PARAMETER list, as the address
     * requirements it asks for: null for a list it cannot take -- a type
     * other than those two, an alignment not a power of two of at least the
     * granularity, or a span not running from a granule to the end of one.
     *
     * @param {number} list @param {number} count
     * @returns {{ alignment: number, lowest: number, highest: number } | null}
     */
    const extendedParameters = (list, count)=>{
        const where = { alignment: 0, lowest: 0, highest: Infinity };
        // A count with no list to count is no list.
        if (wholeAddress(list) === 0 && (count >>> 0) !== 0)
        {
            return null;
        }
        const pointerSize = host.pointerSize ?? 4;
        /** @param {number} at */
        const pointerAt = at=>guest.ptr(at);
        for (let index = 0; index < (count >>> 0); index++)
        {
            const at = wholeAddress(list) + index * MEM_EXTENDED_PARAMETER.SIZE;
            const kind = guest.u8(at);
            if (kind === MEM_EXTENDED_PARAMETER.NUMA_NODE)
            {
                continue;
            }
            if (kind !== MEM_EXTENDED_PARAMETER.ADDRESS_REQUIREMENTS)
            {
                return null;
            }
            const requirements = pointerAt(at + 8);
            if (requirements === 0)
            {
                continue;
            }
            const lowest = pointerAt(requirements);
            const highest = pointerAt(requirements + pointerSize);
            const alignment = pointerAt(requirements + 2 * pointerSize);
            if (alignment !== 0 && (alignment < ALLOCATION_GRANULARITY
                || !Number.isInteger(Math.log2(alignment)))
                || lowest % ALLOCATION_GRANULARITY !== 0
                || highest !== 0 && (highest + 1) % ALLOCATION_GRANULARITY !== 0)
            {
                return null;
            }
            where.alignment = alignment;
            where.lowest = lowest;
            where.highest = highest === 0 ? Infinity : highest;
        }
        return where;
    };

    /** @param {number} heap @param {number} flags @param {number} size @param {string} api */
    const allocateBlock = (heap, flags, size, api)=>{
        const address = allocator.allocate(size, heap);
        if (address === 0)
        {
            refused(api, size);
            return 0;
        }
        if (flags & HEAP_ZERO_MEMORY)
        {
            zeroHandedOver(address, size);
        }
        return address;
    };

    const table = {
        GetProcessHeap: {
            sig: 'HANDLE GetProcessHeap(VOID)',
            returns: 'pointer',
            handler: ()=>processHeap,
            // mov eax, fs:[0x30]; mov eax, [eax + 0x18]; ret -- PEB->ProcessHeap,
            // which the process block is written with from this handler
            code: ()=>Uint8Array.from([0x64, 0xa1, 0x30, 0, 0, 0, 0x8b, 0x40, 0x18, 0xc3]),
            // mov rax, gs:[0x60]; mov rax, [rax + 0x30]; ret -- the same at 64 bits
            long: ()=>Uint8Array.from([0x65, 0x48, 0x8b, 0x04, 0x25, 0x60, 0, 0, 0,
                0x48, 0x8b, 0x40, 0x30, 0xc3]),
        },

        HeapCreate: {
            wholeSizes: true,
            sig: 'HANDLE HeapCreate(DWORD flOptions, SIZE_T dwInitialSize, SIZE_T dwMaximumSize)',
            returns: 'pointer',
            /** @param {number[]} [args] */
            handler: ([options, start, limit] = [0, 0, 0])=>{
                const [initial, maximum] = [sizeOf(start), sizeOf(limit)];
                // A heap with a maximum is fixed: it is a handle of its own,
                // with no control block the guest's small blocks are kept in,
                // so every allocation from it is the host's and counted.
                const most = Math.max(maximum, initial);
                const heap = maximum === 0 ? makeHeap()
                    : allocator.allocate(FIXED_HEAP_HANDLE,
                        { alignment: FIXED_HEAP_ALIGNMENT, owner: FIXED_HEAP });
                if (heap === 0)
                {
                    host.setLastError(ERROR_NOT_ENOUGH_MEMORY);
                    return 0;
                }
                if (maximum !== 0)
                {
                    // No word of an earlier heap's control block left in it
                    // to make the guest's routine take it for one.
                    zero(heap, FIXED_HEAP_HANDLE);
                    bounded.set(heap, roundUp(most, PAGE_SIZE) - FIXED_HEAP_OVERHEAD);
                }
                heaps.add(heap);
                if ((options & HEAP_NO_SERIALIZE) !== 0)
                {
                    unserialized.add(heap);
                }
                return heap;
            },
        },

        /**
         * The low-fragmentation heap is a promise about how the heap lays out
         * small blocks, which this allocator keeps whatever it is told; what
         * is kept is the answer, since a program turns it on and later asks.
         * It cannot be turned off again, and a heap without serialisation
         * cannot have it. Ending the process on corruption is asked of no heap
         * in particular and accepted.
         */
        HeapSetInformation: {
            sig: 'BOOL HeapSetInformation(HANDLE, HEAP_INFORMATION_CLASS, PVOID, SIZE_T)',
            /** @param {number[]} args */
            handler: ([handle, kind, information, length])=>{
                const heap = wholeAddress(handle);
                if (kind === HEAP_ENABLE_TERMINATION_ON_CORRUPTION)
                {
                    return 1;
                }
                if (kind !== HEAP_COMPATIBILITY_INFORMATION || (length >>> 0) < 4
                    || information === 0)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                if (!heaps.has(heap))
                {
                    host.setLastError(ERROR_INVALID_HANDLE);
                    return 0;
                }
                const value = guest.u32(wholeAddress(information));
                if (lowFragmentation.has(heap))
                {
                    if (value === LOW_FRAGMENTATION_HEAP)
                    {
                        return 1;
                    }
                    host.setLastError(ERROR_GEN_FAILURE);
                    return 0;
                }
                if (value === 0)
                {
                    return 1;
                }
                if (value !== LOW_FRAGMENTATION_HEAP || unserialized.has(heap))
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                lowFragmentation.add(heap);
                return 1;
            },
        },

        HeapQueryInformation: {
            sig: 'BOOL HeapQueryInformation(HANDLE, HEAP_INFORMATION_CLASS, PVOID, SIZE_T, '
                + 'PSIZE_T ReturnLength)',
            /** @param {number[]} args */
            handler: ([handle, kind, information, length, returned])=>{
                const heap = wholeAddress(handle);
                if (!heaps.has(heap))
                {
                    host.setLastError(ERROR_NOACCESS);
                    return 0;
                }
                if (kind !== HEAP_COMPATIBILITY_INFORMATION)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                if (returned !== 0)
                {
                    guest.setPtr(wholeAddress(returned), 4);
                }
                if ((length >>> 0) < 4 || information === 0)
                {
                    host.setLastError(ERROR_INSUFFICIENT_BUFFER);
                    return 0;
                }
                guest.set32(wholeAddress(information),
                    lowFragmentation.has(heap) ? LOW_FRAGMENTATION_HEAP : 0);
                return 1;
            },
        },

        HeapDestroy: {
            sig: 'BOOL HeapDestroy(HANDLE hHeap)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                const heap = wholeAddress(handle);
                // Destroying the process heap takes the CRT's own allocations
                // with it, so Windows documents it as forbidden rather than
                // supported-but-fatal.
                if (heap === processHeap || !heaps.has(heap))
                {
                    return 0;
                }
                guestHeap?.destroyHeap(heap);
                for (const address of allocator.owned(heap))
                {
                    allocator.free(address);
                }
                if (bounded.delete(heap))
                {
                    allocator.free(heap);
                }
                allocator.giveBackKept?.();
                heaps.delete(heap);
                unserialized.delete(heap);
                lowFragmentation.delete(heap);
                walks.delete(heap);
                return 1;
            },
        },

        HeapAlloc: {
            sig: 'LPVOID HeapAlloc(HANDLE hHeap, DWORD dwFlags, SIZE_T dwBytes)',
            // By place, as HeapFree's: a list taken apart makes an iterator until V8 has compiled
            // the call well, and a load makes thousands of these.
            /** @param {number[]} args */
            handler: args=>{
                // By number: taken apart, the list makes an iterator until this is compiled.
                const handle = args[0];
                const flags = args[1];
                const heap = wholeAddress(handle);
                if (!heaps.has(heap))
                {
                    return 0;
                }
                const whole = wholeSize(args, 2);
                const size = wholeAddress(whole);
                if (whole !== size || !fits(heap, size, 0))
                {
                    host.setLastError(ERROR_NOT_ENOUGH_MEMORY);
                    return 0;
                }
                return allocateBlock(heap, flags, size, 'HeapAlloc');
            },
            ...routine('alloc'),
        },

        HeapReAlloc: {
            sig: 'LPVOID HeapReAlloc(HANDLE hHeap, DWORD dwFlags, LPVOID lpMem, SIZE_T dwBytes)',
            /** @param {number[]} args */
            handler: args=>{
                const [handle, flags, pointer, bytes] = args;
                const heap = wholeAddress(handle);
                const address = wholeAddress(pointer);
                // No block to resize is no failure of memory: Windows answers
                // NULL and clears the last error (Wine's heap test).
                if (address === 0)
                {
                    host.setLastError(ERROR_SUCCESS);
                    return 0;
                }
                const block = blockOf(heap, address);
                if (!block)
                {
                    return 0;
                }
                const moved = wholeSize(args, 3) === bytes >>> 0
                    && fits(heap, bytes >>> 0, block.size)
                    ? reallocate(block, bytes >>> 0, {
                        zeroTail: (flags & HEAP_ZERO_MEMORY) !== 0,
                        mayMove: (flags & HEAP_REALLOC_IN_PLACE_ONLY) === 0,
                    })
                    : 0;
                // Grown nowhere, in place or not: STATUS_NO_MEMORY's error.
                if (moved === 0)
                {
                    host.setLastError(ERROR_NOT_ENOUGH_MEMORY);
                }
                return moved;
            },
            ...routine('reAlloc'),
        },

        HeapFree: {
            sig: 'BOOL HeapFree(HANDLE hHeap, DWORD dwFlags, LPVOID lpMem)',
            /** @param {number[]} args */
            handler: args=>{
                const address = wholeAddress(args[2]);
                // free(NULL) is a no-op in C and CRT wrappers pass it straight
                // through, so answering TRUE keeps those wrappers honest.
                if (address === 0)
                {
                    return 1;
                }
                if (!blockOf(args[0], address))
                {
                    return 0;
                }
                userInfo.delete(address);
                return allocator.free(address) ? 1 : 0;
            },
            ...routine('free'),
        },

        HeapSize: {
            sig: 'SIZE_T HeapSize(HANDLE hHeap, DWORD dwFlags, LPCVOID lpMem)',
            /** @param {number[]} args */
            handler: ([handle, , pointer])=>{
                const block = blockOf(handle, wholeAddress(pointer));
                // The requested size, not the rounded one: a program that copies
                // HeapSize bytes out of a block would otherwise read whatever
                // padding follows it.
                return block ? block.size : INVALID_SIZE;
            },
            ...routine('size'),
        },

        /**
         * What the call does is the allocation type's to say, and the address
         * only says where: MEM_RESERVE at an address places a reservation
         * there, MEM_COMMIT alone commits pages of one already made, and
         * MEM_RESET marks committed pages as holding nothing worth keeping. A
         * type naming none of those, or MEM_RESET with either of the others,
         * is refused, as Windows refuses it.
         */
        VirtualAlloc: {
            wholeSizes: true,
            sig: 'LPVOID VirtualAlloc(LPVOID lpAddress, SIZE_T dwSize, DWORD flAllocationType, '
                + 'DWORD flProtect)',
            /** @param {number[]} args */
            handler: ([pointer, bytes, type, protect])=>{
                if ((type & MEM_COMMIT) !== 0)
                {
                    chosen(protect);
                }
                return virtualAlloc(pointer, bytes, type, protect, null);
            },
        },

        /**
         * VirtualAlloc with its parameters in a list: a new reservation's
         * alignment and the span it must lie in
         * (MemExtendedParameterAddressRequirements), and a NUMA node, which a
         * machine of one node has no choice of. A process is this one, as
         * NULL or the pseudo-handle. A placeholder is a reservation made to be
         * replaced (`placeholderAlloc`); VirtualFree splits, joins and
         * restores them (`placeholderFree`).
         */
        VirtualAlloc2: {
            wholeSizes: true,
            sig: 'PVOID VirtualAlloc2(HANDLE Process, PVOID BaseAddress, SIZE_T Size, '
                + 'ULONG AllocationType, ULONG PageProtection, '
                + 'MEM_EXTENDED_PARAMETER *ExtendedParameters, ULONG ParameterCount)',
            /** @param {number[]} args */
            handler: ([process, pointer, size, type, protect, list, count])=>{
                if ((process >>> 0) !== 0 && (process >>> 0) !== CURRENT_PROCESS)
                {
                    host.divergence?.('VirtualAlloc2', `process 0x${(process >>> 0)
                        .toString(16)} is not the running one`);
                    host.setLastError(ERROR_INVALID_HANDLE);
                    return 0;
                }
                const where = extendedParameters(list, count);
                if (!where)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                if ((type & MEM_COMMIT) !== 0)
                {
                    chosen(protect);
                }
                return placeholderAlloc(pointer, size, type, protect, where)
                    ?? virtualAlloc(pointer, size, type, protect, where);
            },
        },

        /**
         * Exactly one of MEM_DECOMMIT and MEM_RELEASE, the release perhaps with
         * a placeholder flag (`placeholderFree`). A release names the
         * reservation by its base and frees all of it, so it takes no size; a
         * decommit names pages anywhere inside one. Each failure says why
         * through the last error: an address that is not a reservation's is
         * ERROR_INVALID_ADDRESS, a malformed request ERROR_INVALID_PARAMETER.
         */
        VirtualFree: {
            wholeSizes: true,
            sig: 'BOOL VirtualFree(LPVOID lpAddress, SIZE_T dwSize, DWORD dwFreeType)',
            /** @param {number[]} args */
            handler: ([pointer, bytes, type])=>{
                host.reprotected?.('free');
                const address = wholeAddress(pointer);
                const kind = type >>> 0;
                const size = sizeOf(bytes);
                if (kind === (MEM_RELEASE | MEM_PRESERVE_PLACEHOLDER)
                    || kind === (MEM_RELEASE | MEM_COALESCE_PLACEHOLDERS))
                {
                    return placeholderFree(address, size, kind & ~MEM_RELEASE);
                }
                if (kind !== MEM_DECOMMIT && kind !== MEM_RELEASE)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                const block = allocator.blockContaining(address);
                if (!block || block.owner !== VIRTUAL)
                {
                    host.setLastError(ERROR_INVALID_ADDRESS);
                    return 0;
                }
                const end = block.address + block.capacity;
                if (kind === MEM_RELEASE)
                {
                    if (size !== 0)
                    {
                        host.setLastError(ERROR_INVALID_PARAMETER);
                        return 0;
                    }
                    if (address !== block.address)
                    {
                        host.setLastError(ERROR_INVALID_ADDRESS);
                        return 0;
                    }
                    release(address, end);
                    return 1;
                }
                // Decommit keeps the reservation and closes the pages where the
                // processor faults a closed one (`settleAccess`). What is
                // remembered is the range, because a commit of it later has to
                // read as zeroes: Windows took those pages away and gives back
                // new ones.
                //
                // No size is the whole reservation, and only from its base: a
                // page inside it with no size is refused and nothing is taken
                // (Wine's NtFreeVirtualMemory, STATUS_FREE_VM_NOT_AT_BASE).
                // World of Warcraft's allocator decommits its pages one by one
                // and then names the first of them with no size; taken as the
                // rest of the reservation, that closed the MPQ hash table it
                // had just read beside them.
                const page = roundDown(address, PAGE_SIZE);
                if (size === 0 && page !== block.address)
                {
                    host.setLastError(ERROR_INVALID_ADDRESS);
                    return 0;
                }
                const to = size === 0 ? end : roundUp(address + size, PAGE_SIZE);
                if (to > end)
                {
                    host.setLastError(ERROR_INVALID_ADDRESS);
                    return 0;
                }
                giveBack(block.address, Math.max(page, block.address), to);
                markCommitted(block.address, Math.max(page, block.address), to, false);
                unbackDecommitted(block.address, end, Math.max(page, block.address), to);
                protections.get(block.address)?.pages.clear(Math.max(page, block.address), to);
                settleAccess(block.address, Math.max(page, block.address), to);
                return 1;
            },
        },

        /**
         * The committed pages of a MEM_WRITE_WATCH reservation written since
         * the watch began or was last reset, the program's stores on any
         * executor and the engine's own (`watchWrites`); with
         * WRITE_WATCH_FLAG_RESET the pages told start over. Where the engine
         * cannot tell writes every committed page is told: what a collector
         * rescans is more than it must, never less. A range outside a watched
         * reservation, or no room for an answer, fails with (UINT)-1.
         */
        GetWriteWatch: {
            wholeSizes: true,
            sig: 'UINT GetWriteWatch(DWORD dwFlags, PVOID lpBaseAddress, SIZE_T dwRegionSize, '
                + 'PVOID *lpAddresses, ULONG_PTR *lpdwCount, LPDWORD lpdwGranularity)',
            /** @param {number[]} args */
            handler: ([flags, base, bytes, addresses, count, granularity])=>{
                const address = wholeAddress(base);
                const block = watchedRegion(address, sizeOf(bytes));
                if ((flags & ~WRITE_WATCH_FLAG_RESET) !== 0 || !block)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0xffffffff;
                }
                const room = wholeAddress(count) === 0 ? -1 : guest.ptr(wholeAddress(count));
                if (room === 0)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0xffffffff;
                }
                if (room < 0 || wholeAddress(granularity) === 0 || wholeAddress(addresses) === 0)
                {
                    host.setLastError(ERROR_NOACCESS);
                    return 0xffffffff;
                }
                const end = address + sizeOf(bytes);
                const tracked = writesIn(block, address, end);
                if (tracked === null)
                {
                    host.divergence?.('GetWriteWatch',
                        'writes are not tracked; every committed page is told as written');
                }
                /** @type {number[]} */
                const written = [];
                for (const range of committed.get(block.address) ?? [])
                {
                    let page = Math.max(range.from, roundDown(address, PAGE_SIZE));
                    for (; page < Math.min(range.to, end) && written.length < room;
                        page += PAGE_SIZE)
                    {
                        if (tracked === null || tracked.has(page / PAGE_SIZE))
                        {
                            written.push(page);
                        }
                    }
                }
                if (tracked !== null && (flags & WRITE_WATCH_FLAG_RESET) !== 0)
                {
                    for (const page of written)
                    {
                        tracked.delete(page / PAGE_SIZE);
                    }
                }
                // PVOID and ULONG_PTR: eight bytes each in a 64-bit process, the upper half zero.
                const wide = host.pointerSize === 8;
                const stride = wide ? 8 : 4;
                written.forEach((page, at)=>
                    guest.setPtr(wholeAddress(addresses) + at * stride, page));
                guest.setPtr(wholeAddress(count), written.length);
                guest.set32(wholeAddress(granularity), PAGE_SIZE);
                return 0;
            },
        },

        /** Starts the watch over the range: its pages count as not written. */
        ResetWriteWatch: {
            wholeSizes: true,
            sig: 'UINT ResetWriteWatch(LPVOID lpBaseAddress, SIZE_T dwRegionSize)',
            /** @param {number[]} args */
            handler: ([base, bytes])=>{
                const address = wholeAddress(base);
                const block = watchedRegion(address, sizeOf(bytes));
                if (!block)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0xffffffff;
                }
                const end = address + sizeOf(bytes);
                const tracked = writesIn(block, address, end);
                const last = Math.ceil(end / PAGE_SIZE);
                for (let page = Math.floor(address / PAGE_SIZE); page < last; page++)
                {
                    tracked?.delete(page);
                }
                return 0;
            },
        },

        /**
         * The global family (`moveable.js`): a fixed block is its own handle,
         * a moveable one an entry of the process's handle table that GlobalLock
         * turns into a pointer.
         */
        GlobalAlloc: {
            sig: 'HGLOBAL GlobalAlloc(UINT uFlags, SIZE_T dwBytes)',
            /** @param {number[]} args */
            handler: ([flags, bytes])=>globals.global.allocate(flags >>> 0, bytes >>> 0),
            ...routine('globalAlloc'),
        },

        GlobalReAlloc: {
            sig: 'HGLOBAL GlobalReAlloc(HGLOBAL hMem, SIZE_T dwBytes, UINT uFlags)',
            /** @param {number[]} args */
            handler: ([handle, bytes, flags])=>
                globals.global.reallocate(wholeAddress(handle), bytes >>> 0, flags >>> 0),
        },

        GlobalFlags: {
            sig: 'UINT GlobalFlags(HGLOBAL hMem)',
            /** @param {number[]} args */
            handler: ([handle])=>globals.global.flags(wholeAddress(handle)),
        },

        /** NULL on success, the handle back on failure. */
        GlobalFree: {
            sig: 'HGLOBAL GlobalFree(HGLOBAL hMem)',
            /** @param {number[]} args */
            handler: ([handle])=>globals.global.free(wholeAddress(handle)),
            ...routine('globalFree'),
        },

        GlobalLock: {
            sig: 'LPVOID GlobalLock(HGLOBAL hMem)',
            /** @param {number[]} args */
            handler: ([handle])=>globals.global.lock(wholeAddress(handle)),
        },

        /** TRUE while the block stays locked. */
        GlobalUnlock: {
            sig: 'BOOL GlobalUnlock(HGLOBAL hMem)',
            /** @param {number[]} args */
            handler: ([handle])=>globals.global.unlock(wholeAddress(handle)),
        },

        /**
         * GlobalWire and GlobalFix, GlobalUnWire and GlobalUnfix: the 16-bit
         * calls that fixed a block in low memory, which on Win32 lock and
         * unlock it.
         *
         * LPVOID GlobalWire(HGLOBAL), VOID GlobalFix(HGLOBAL),
         */
        GlobalWire: {
            sig: 'LPVOID GlobalWire(HGLOBAL)',
            /** @param {number[]} args */
            handler: ([handle])=>globals.global.lock(wholeAddress(handle)),
        },
        GlobalFix: {
            sig: 'void GlobalFix(HGLOBAL hMem)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                globals.global.lock(wholeAddress(handle));
                return 0;
            },
        },
        GlobalUnWire: {
            sig: 'BOOL GlobalUnWire(HGLOBAL)',
            /** @param {number[]} args */
            handler: ([handle])=>globals.global.unlock(wholeAddress(handle)),
        },
        GlobalUnfix: {
            sig: 'void GlobalUnfix(HGLOBAL hMem)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                globals.global.unlock(wholeAddress(handle));
                return 0;
            },
        },

        GlobalSize: {
            sig: 'SIZE_T GlobalSize(HGLOBAL hMem)',
            /** @param {number[]} args */
            handler: ([handle])=>globals.global.size(wholeAddress(handle)),
        },

        GlobalHandle: {
            sig: 'HGLOBAL GlobalHandle(LPCVOID pMem)',
            /** @param {number[]} args */
            handler: ([address])=>globals.global.handleOf(wholeAddress(address)),
        },

        /**
         * The global family in
         * the local spelling, whose LMEM_DISCARDABLE is 0x0f00 and which has
         * no DDE sharing; a handle one spelling makes the other takes.
         */
        LocalAlloc: {
            sig: 'HLOCAL LocalAlloc(UINT uFlags, SIZE_T uBytes)',
            /** @param {number[]} args */
            handler: ([flags, bytes])=>globals.local.allocate(flags >>> 0, bytes >>> 0),
        },

        LocalFree: {
            sig: 'HLOCAL LocalFree(HLOCAL hMem)',
            /** @param {number[]} args */
            handler: ([handle])=>globals.local.free(wholeAddress(handle)),
        },

        /**
         * Reports how many there are whatever room the caller offered, which is
         * the two-call protocol: asked with room for none, it answers with the
         * count so the caller can allocate and ask again.
         */
        GetProcessHeaps: {
            sig: 'DWORD GetProcessHeaps(DWORD NumberOfHeaps, PHANDLE ProcessHeaps)',
            /** @param {number[]} args */
            handler: ([count, buffer])=>{
                if (buffer !== 0 && (count >>> 0) >= heaps.size)
                {
                    let at = wholeAddress(buffer);
                    host.assertWrite?.(at, heaps.size * word);
                    for (const heap of heaps)
                    {
                        guest.setPtr(at, heap);
                        at += word;
                    }
                }
                return heaps.size;
            },
        },

        /**
         * A heap is serialised against other threads on Windows and a caller
         * takes the lock to walk it without anything changing underneath. Guest
         * threads here are switched by the scheduler and never inside a host
         * call, so a walk cannot be interrupted and the lock has nothing to
         * exclude. The handle is still checked, because a caller that locked the
         * wrong heap wants to know.
         */
        HeapLock: {
            sig: 'BOOL HeapLock(HANDLE hHeap)',
            /** @param {number[]} args */
            handler: ([handle])=>heaps.has(handle) ? 1 : 0,
        },

        HeapUnlock: {
            sig: 'BOOL HeapUnlock(HANDLE hHeap)',
            /** @param {number[]} args */
            handler: ([handle])=>heaps.has(handle) ? 1 : 0,
        },

        /**
         * With a pointer, whether that block belongs to that heap; without one,
         * whether the heap exists. Both are real answers rather than a constant
         * yes -- a debug runtime calls this after every allocation and treats a
         * no as corruption, so answering yes for a block that was freed would
         * hide exactly what it is looking for.
         */
        HeapValidate: {
            sig: 'BOOL HeapValidate(HANDLE hHeap, DWORD dwFlags, LPCVOID lpMem)',
            /** @param {number[]} args */
            handler: ([handle, , address])=>{
                const heap = wholeAddress(handle);
                if (!heaps.has(heap))
                {
                    return 0;
                }
                return address === 0 ? 1 : (blockOf(heap, wholeAddress(address)) ? 1 : 0);
            },
        },

        /**
         * Returns the largest free span. The allocator coalesces on free, so
         * there is never anything to compact and the number is simply measured.
         * Zero would mean the heap is full, which it is not.
         */
        HeapCompact: {
            sig: 'SIZE_T HeapCompact(HANDLE hHeap, DWORD dwFlags)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                if (!heaps.has(wholeAddress(handle)))
                {
                    return 0;
                }
                allocator.giveBackKept?.();
                return allocator.diagnostics().largestFree;
            },
        },

        /**
         * The heap as one region, its control block, and then each of its
         * busy blocks by address: the heaps share the process's arena rather
         * than each holding reservations of its own (decisions.md A272), so
         * there is no free block or uncommitted range that is a heap's to
         * report. A walk starts at a NULL lpData and goes on from the entry
         * it was handed back; it ends with ERROR_NO_MORE_ITEMS, and an entry
         * that is none of the heap's is ERROR_INVALID_PARAMETER.
         */
        HeapWalk: {
            sig: 'BOOL HeapWalk(HANDLE hHeap, LPPROCESS_HEAP_ENTRY lpEntry)',
            /** @param {number[]} args */
            handler: ([handle, entry])=>{
                const heap = wholeAddress(handle);
                const at = wholeAddress(entry);
                if (!heaps.has(heap))
                {
                    host.setLastError(ERROR_INVALID_HANDLE);
                    return 0;
                }
                if (at === 0)
                {
                    host.setLastError(ERROR_NOACCESS);
                    return 0;
                }
                const previous = guest.ptr(at);
                // The blocks are listed once, as the walk starts, and each step
                // finds its place in that list: a walk of n blocks is not n sorts.
                const blocks = previous === 0 ? undefined : walks.get(heap);
                const addresses = blocks ?? allocator.owned(heap).sort(byAddress);
                if (previous === 0)
                {
                    const regionSize = guestHeap?.isHeap(heap) ? CONTROL.SIZE
                        : bounded.has(heap) ? FIXED_HEAP_HANDLE : 0;
                    const last = addresses.at(-1);
                    const end = last === undefined ? heap + regionSize
                        : last + (allocator.block(last)?.size ?? 0);
                    const first = addresses[0] ?? heap + regionSize;
                    let used = 0;
                    for (const address of addresses)
                    {
                        used += allocator.block(address)?.size ?? 0;
                    }
                    const union = writeEntry(at, heap, regionSize, 0, PROCESS_HEAP_REGION);
                    guest.set32(union, regionSize + used);
                    guest.set32(union + 4, 0);
                    guest.setPtr(union + 8, first);
                    guest.setPtr(union + 8 + word, end);
                    walks.set(heap, addresses);
                    return 1;
                }
                let index = previous === heap ? 0 : sortedIndex(addresses, previous);
                if (previous !== heap && addresses[index] !== previous)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                index += previous === heap ? 0 : 1;
                // A block freed since the walk began is passed over.
                while (index < addresses.length && blockOf(heap, addresses[index]) === null)
                {
                    index++;
                }
                const next = addresses[index];
                if (next === undefined)
                {
                    walks.delete(heap);
                    host.setLastError(ERROR_NO_MORE_ITEMS);
                    return 0;
                }
                const size = allocator.block(next)?.size ?? 0;
                const info = userInfo.get(next);
                const moveable = info !== undefined && (info.flags & MOVEABLE_USER_FLAGS) !== 0;
                // A block's header, and the bytes its size was rounded up by.
                const alignment = word === 8 ? ALIGNMENT_64 : ALIGNMENT;
                const overhead = BLOCK_HEADER + roundUp(size, alignment) - size;
                const flags = PROCESS_HEAP_ENTRY_BUSY
                    | (moveable ? PROCESS_HEAP_ENTRY_MOVEABLE : 0);
                const union = writeEntry(at, next, size, overhead, flags);
                guest.setPtr(union, moveable ? info.value : 0);
                for (let offset = word; offset < 8 + 2 * word; offset += 4)
                {
                    guest.set32(union + offset, 0);
                }
                if (!blocks)
                {
                    walks.set(heap, addresses);
                }
                return 1;
            },
        },

        /**
         * What the heap's live blocks add up to, as asked for, with the
         * structure's own size in its first field or ERROR_INVALID_PARAMETER.
         * The blocks sit in pages the arena already holds, so what is
         * committed and what is reserved are both the allocated figure.
         */
        HeapSummary: {
            sig: 'BOOL HeapSummary(HANDLE hHeap, DWORD dwFlags, LPHEAP_SUMMARY lpSummary)',
            /** @param {number[]} args */
            handler: ([handle, , summary])=>{
                const heap = wholeAddress(handle);
                const at = wholeAddress(summary);
                if (at === 0 || guest.u32(at) !== 5 * word)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                if (!heaps.has(heap))
                {
                    host.setLastError(ERROR_INVALID_HANDLE);
                    return 0;
                }
                // HEAP_SUMMARY starts with cb, followed by four aligned SIZE_Ts.
                const allocated = allocator.ownedBytes(heap, 0);
                host.assertWrite?.(at, 5 * word);
                if (word === 8)
                {
                    guest.set32(at + 4, 0);
                }
                guest.setPtr(at + word, allocated);
                guest.setPtr(at + 2 * word, allocated);
                guest.setPtr(at + 3 * word, allocated);
                guest.setPtr(at + 4 * word, 0);
                return 1;
            },
        },

        /**
         * PAGE_NOACCESS and PAGE_GUARD are the protections enforced, on a
         * reservation's pages and where the processor faults a closed page: a
         * program that closes pages to catch the touch of them gets its fault
         * (a guard page once, `GUARD_PAGES`). Every other request
         * is already satisfied -- a page that is open is readable, writable and
         * executable -- so a runtime making its generated code executable gets
         * what it asked for.
         *
         * A reservation's page keeps the protection asked and hands it back
         * as the old one (A248); a range reaching an uncommitted page, or a
         * protection private memory cannot have, is refused. Elsewhere the
         * old protection is what this build offers. lpflOldProtect must be
         * written, because a caller that puts the protection back afterwards
         * reads it from there.
         */
        VirtualProtect: {
            wholeSizes: true,
            sig: 'BOOL VirtualProtect(LPVOID lpAddress, SIZE_T dwSize, DWORD flNewProtect, '
                + 'PDWORD lpflOldProtect)',
            /** @param {number[]} args */
            handler: ([address, bytes, protect, oldProtect])=>{
                host.reprotected?.('protect');
                const size = sizeOf(bytes);
                if (address === 0 || size === 0)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                // The old protection is not optional: Windows writes it before
                // it changes anything, and faults on nowhere to write it.
                if (oldProtect === 0)
                {
                    host.setLastError(ERROR_NOACCESS);
                    return 0;
                }
                const block = allocator.blockContaining(wholeAddress(address));
                const first = roundDown(wholeAddress(address), PAGE_SIZE);
                const given = protect >>> 0;
                if (block?.owner === VIRTUAL && !privateProtection(given))
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                // Only committed pages have a protection to change: a range
                // that reaches a reserved one is refused whole.
                if (block?.owner === VIRTUAL)
                {
                    const end = roundUp(wholeAddress(address) + size, PAGE_SIZE);
                    const covered = (committed.get(block.address) ?? [])
                        .some(range=>range.from <= first && range.to >= end);
                    if (!covered)
                    {
                        host.setLastError(ERROR_INVALID_ADDRESS);
                        return 0;
                    }
                }
                const view = block?.owner === VIRTUAL ? null : host.viewAt?.(first) ?? null;
                if (view)
                {
                    return protectView(view, first, wholeAddress(address) + size,
                        protect >>> 0, wholeAddress(oldProtect)) ? 1 : 0;
                }
                const image = block?.owner === VIRTUAL ? null : imageAt(first);
                if (image)
                {
                    // An image's pages keep what they are given, a writable
                    // protection as its copy-on-write form as a view of an
                    // image's are (`imageWriteCopy`), read back and handed
                    // back as the old protection; the range stays inside the
                    // image.
                    const end = roundUp(wholeAddress(address) + size, PAGE_SIZE);
                    if (end > image.base + image.layout.size || !imageProtection(protect >>> 0))
                    {
                        host.setLastError(end > image.base + image.layout.size
                            ? ERROR_INVALID_ADDRESS : ERROR_INVALID_PARAMETER);
                        return 0;
                    }
                    // A page made writable is the program's private copy from now on: its
                    // frame is kept, not filled again from the file (the memory's `own`).
                    // Refused here where there is no commit for it, as a write to it
                    // could not be.
                    const copied = imageWriteCopy(given);
                    if (copyOnWrite(copied) && host.own?.(first, end) === false)
                    {
                        host.setLastError(ERROR_COMMITMENT_LIMIT);
                        return 0;
                    }
                    // What was written under the old protection is settled
                    // first, and a page already copied asked to be
                    // copy-on-write again is read-write, as a view's is.
                    takeImageCopies(image, first, end);
                    guest.set32(wholeAddress(oldProtect), imagePageProtection(image, first));
                    const record = imageRecord(image);
                    for (let page = first; page < end; page += PAGE_SIZE)
                    {
                        record.pages.set(page,
                            record.copied?.has(page) ? writtenCopy(copied) : copied);
                    }
                    if (copyOnWrite(copied) && record.watch === undefined)
                    {
                        record.watch = host.watchWrites?.(image.base, image.layout.size) ?? null;
                    }
                    return 1;
                }
                const kept = block?.owner === VIRTUAL ? protections.get(block.address) : undefined;
                const was = block?.owner === VIRTUAL
                    && unreadable.get(block.address)?.get(first) === true;
                guest.set32(wholeAddress(oldProtect), kept?.pages.get(first)
                    ?? (was ? PAGE_NOACCESS
                        : ownProtection(block, first)));
                const arenaEnd = host.arena.base + host.arena.size;
                const pagesEnd = roundUp(wholeAddress(address) + size, PAGE_SIZE);
                if ((!block || !isApart(block)) && first >= host.arena.base && first < arenaEnd
                    && privateProtection(given))
                {
                    heapPages.set(first, Math.min(arenaEnd, pagesEnd), given);
                }
                if (block && block.owner === VIRTUAL)
                {
                    const end = Math.min(pagesEnd, block.address + block.capacity);
                    chosen(protect);
                    noteProtection(block.address, first, end, given);
                    settleAccess(block.address, first, end);
                }
                return 1;
            },
        },

        /**
         * Nothing to do and it must still succeed. A program that has just
         * written code -- a runtime, a patched import, a copy-protection
         * trampoline -- calls this before jumping into it, and treats failure as
         * a reason not to jump. The processor here notices a written code page
         * on its own, so the request is already satisfied by the time it arrives.
         */
        FlushInstructionCache: {
            sig: flushInstructionCache.sig,
            ...guestEntry(inGuest.FlushInstructionCache, COMPILED.FlushInstructionCache, {},
                flushInstructionCache),
        },

        /**
         * The arena is answered from the allocator, which knows what is in it:
         * a VirtualAlloc reservation as its own allocation, committed and
         * reserved page by page; free arena as free; and the heap's blocks as
         * committed memory. Anything else is answered from the memory layer's
         * region map when the assembling caller supplied one.
         *
         * Every answer covers the whole run of pages that share the state of
         * the one asked about, because a guest that walks its address space
         * with `address += RegionSize` (a crash reporter, a heap manager)
         * would otherwise step one page at a time across every gigabyte.
         *
         * Free is said only where VirtualAlloc can reserve, which is inside the
         * arena: an address nothing maps outside it is reported reserved, by
         * someone else, since a program that finds free space goes on to
         * reserve it there.
         */
        VirtualQuery: {
            sig: 'SIZE_T VirtualQuery(LPCVOID lpAddress, PMEMORY_BASIC_INFORMATION lpBuffer, '
                + 'SIZE_T dwLength)',
            /** @param {number[]} args */
            handler: args=>{
                const [, buffer, length] = args;
                if (buffer === 0 || (length >>> 0) < MEMORY_BASIC_INFORMATION.SIZE)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                // Whole: a walk past 4 GiB that came back with the low half would go round.
                const at = args[0] >= 2 ** 32 ? args[0] : pointerArg(args, 0);
                if (at >= spaceTop())
                {
                    // Windows refuses a query at or above lpMaximumApplicationAddress
                    // outright, which is what stops a walker there; answering a free
                    // region here would give it a RegionSize of 0 and no way to advance.
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                return regionAnswer(at, writeRegion, wholeAddress(buffer));
            },
        },

        /**
         * Each PSAPI_WORKING_SET_EX_INFORMATION's page, as VirtualQuery sees
         * it: a committed page is resident -- there is no paging, guest
         * memory is one buffer always present -- with its protection, an
         * image's shared once; any other is not valid. Only this process's.
         */
        K32QueryWorkingSetEx: {
            sig: 'BOOL K32QueryWorkingSetEx(HANDLE hProcess, PVOID pv, DWORD cb)',
            /** @param {number[]} args */
            handler: ([process, entries, length])=>{
                if ((process >>> 0) !== CURRENT_PROCESS)
                {
                    host.setLastError(ERROR_INVALID_HANDLE);
                    return 0;
                }
                const stride = 2 * word;
                const count = Math.floor((length >>> 0) / stride);
                const first = wholeAddress(entries);
                if (first === 0 || count === 0)
                {
                    host.setLastError(ERROR_BAD_LENGTH);
                    return 0;
                }
                for (let index = 0; index < count; index++)
                {
                    const entry = first + index * stride;
                    const at = guest.ptr(entry);
                    const attributes = at >= spaceTop() ? 0 : regionAnswer(at, attributesOf);
                    guest.setPtr(entry + word, attributes);
                }
                return 1;
            },
        },

        /**
         * A promise not to need the contents again: the frames under a committed
         * range let them go now (`hint`), ERROR_SUCCESS; anything else
         * ERROR_INVALID_PARAMETER.
         */
        DiscardVirtualMemory: {
            wholeSizes: true,
            sig: 'DWORD DiscardVirtualMemory(PVOID VirtualAddress, SIZE_T Size)',
            noRoom: 8,
            /** @param {number[]} args */
            handler: ([address, size])=>hinted('discard', address, size),
        },

        /**
         * Contents the program may lose until it reclaims them: let go of when room
         * is wanted. A committed range of whole pages and a priority Windows names
         * (VMOfferPriorityVeryLow to Normal) answer ERROR_SUCCESS.
         */
        OfferVirtualMemory: {
            wholeSizes: true,
            sig: 'DWORD OfferVirtualMemory(PVOID VirtualAddress, SIZE_T Size, DWORD Priority)',
            noRoom: 8,
            /** @param {number[]} args */
            handler: ([address, size, priority])=>((priority >>> 0) < 1 || (priority >>> 0) > 4
                || pageOffset(address, size) ? ERROR_INVALID_PARAMETER
                : hinted('offer', address, size)),
        },

        /**
         * An offer taken back: ERROR_SUCCESS where the contents are as they were,
         * ERROR_BUSY where they went meanwhile (the pages read zeros).
         */
        ReclaimVirtualMemory: {
            wholeSizes: true,
            sig: 'DWORD ReclaimVirtualMemory(PVOID VirtualAddress, SIZE_T Size)',
            noRoom: 8,
            /** @param {number[]} args */
            handler: ([address, size])=>(pageOffset(address, size) ? ERROR_INVALID_PARAMETER
                : hinted('reclaim', address, size)),
        },

        /**
         * A hint that the ranges will be read soon: their frames read back now
         * (`hint`). TRUE for this process; another's ranges are its own to bring in; no
         * range at all is refused.
         */
        PrefetchVirtualMemory: {
            sig: 'BOOL PrefetchVirtualMemory(HANDLE hProcess, '
                + 'ULONG_PTR NumberOfEntries, '
                + 'PWIN32_MEMORY_RANGE_ENTRY VirtualAddresses, ULONG Flags)',
            /** @param {number[]} args */
            handler: args=>{
                const [process, count] = args;
                if (countOf(count) === 0)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                if ((process >>> 0) !== CURRENT_PROCESS)
                {
                    return 1;
                }
                const width = guest.pointerSize;
                const entries = pointerArg(args, 2);
                for (let k = 0, entered = countOf(count); k < entered; k++)
                {
                    const at = entries + k * 2 * width;
                    const from = guest.ptr(at);
                    host.hint?.('pageIn', from, from + guest.ptr(at + width));
                }
                return 1;
            },
        },

        /**
         * Locking pages into the working set is a promise about paging, and
         * there is no paging here -- guest memory is one buffer that is always
         * present. The promise therefore already holds, except over a guard
         * page: locking touches it, which takes its guard away and fails the
         * call with STATUS_GUARD_PAGE_VIOLATION as its error, so that a second
         * call succeeds. A range not all committed is refused, as its page says.
         */
        VirtualLock: {
            wholeSizes: true,
            sig: 'BOOL VirtualLock(LPVOID lpAddress, SIZE_T dwSize)',
            /** @param {number[]} args */
            handler: ([address, given])=>{
                const size = sizeOf(given);
                if (address === 0 || size === 0)
                {
                    return 0;
                }
                const from = roundDown(wholeAddress(address), PAGE_SIZE);
                const end = roundUp(wholeAddress(address) + size, PAGE_SIZE);
                if (!committedTo(from, end))
                {
                    host.setLastError(ERROR_NOACCESS);
                    return 0;
                }
                let guarded = false;
                for (let page = from; page < end; page += PAGE_SIZE)
                {
                    guarded = touchGuard(page) || guarded;
                }
                if (guarded)
                {
                    host.setLastError(STATUS_GUARD_PAGE_VIOLATION);
                    return 0;
                }
                return 1;
            },
        },

        VirtualUnlock: {
            wholeSizes: true,
            sig: 'BOOL VirtualUnlock(LPVOID lpAddress, SIZE_T dwSize)',
            /** @param {number[]} args */
            handler: ([address, size])=>address !== 0 && sizeOf(size) !== 0 ? 1 : 0,
        },

        /**
         * What the arena actually holds, not a number chosen to look generous. A
         * program sizes a cache from this, and one told about memory that is not
         * there allocates until it fails.
         *
         * dwLength is written back because the structure is versioned by its own
         * size and a caller checks it.
         */
        GlobalMemoryStatus: {
            sig: 'VOID GlobalMemoryStatus(LPMEMORYSTATUS lpBuffer)',
            /** @param {number[]} args */
            handler: ([buffer])=>{
                if (buffer === 0)
                {
                    return 0;
                }
                writeStatus(wholeAddress(buffer), false);
                return 0;
            },
        },

        /**
         * BOOL K32GetProcessMemoryInfo(HANDLE Process,
         *     PPROCESS_MEMORY_COUNTERS ppsmemCounters, DWORD cb),
         * psapi's GetProcessMemoryInfo.
         *
         * The bytes the arena has handed out are the working set, the page
         * file use and the private bytes alike: nothing is paged out or
         * shared. The peak is the most seen by any call so far. A buffer
         * smaller than the plain structure is refused with ERROR_BAD_LENGTH;
         * one large enough for the Ex form gets PrivateUsage too, and cb says
         * which form was written. The only address space is the running one.
         */
        K32GetProcessMemoryInfo: {
            sig: 'BOOL K32GetProcessMemoryInfo(HANDLE Process, '
                + 'PPROCESS_MEMORY_COUNTERS ppsmemCounters, DWORD cb)',
            /** @param {number[]} args */
            handler: ([, buffer, cb])=>{
                // PROCESS_MEMORY_COUNTERS has two DWORDs followed by eight
                // SIZE_Ts. The Ex form ends with one more, PrivateUsage.
                const plain = 8 + 8 * word;
                if ((cb >>> 0) < plain)
                {
                    host.setLastError(ERROR_BAD_LENGTH);
                    return 0;
                }
                if (buffer === 0)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                const at = wholeAddress(buffer);
                const size = (cb >>> 0) >= plain + word ? plain + word : plain;
                const used = Math.max(0, host.arena.size - freeInArena());
                peakUsed = Math.max(peakUsed, used);
                host.assertWrite?.(at, size);
                guest.set32(at, size);
                guest.set32(at + 4, 0);
                guest.setPtr(at + 8, peakUsed);
                guest.setPtr(at + 8 + word, used);
                for (let i = 2; i < 6; i++)
                {
                    guest.setPtr(at + 8 + i * word, 0); // pool quotas
                }
                guest.setPtr(at + 8 + 6 * word, used);
                guest.setPtr(at + 8 + 7 * word, peakUsed);
                if (size > plain)
                {
                    guest.setPtr(at + plain, used);
                }
                return 1;
            },
        },

        /**
         * BOOL K32GetPerformanceInfo(PPERFORMANCE_INFORMATION pPerformanceInformation,
         *     DWORD cb), psapi's GetPerformanceInfo.
         *
         * The arena is the machine: its size is the physical memory and the
         * commit limit, what it has handed out the commit charge. A cb other
         * than the structure's own size is ERROR_BAD_LENGTH, as Wine's psapi
         * tests find Windows answering. No kernel or cache is modelled, so
         * those read zero, and handles are not counted across the machine.
         * The process and thread counts are the kernel's when the host has
         * them, the one running process and thread otherwise.
         */
        K32GetPerformanceInfo: {
            sig: 'BOOL K32GetPerformanceInfo(PPERFORMANCE_INFORMATION pPerformanceInformation, '
                + 'DWORD cb)',
            /** @param {number[]} args */
            handler: ([buffer, cb])=>{
                // PERFORMANCE_INFORMATION: cb, ten aligned SIZE_Ts and
                // three DWORD counts. The wide form has padding at both ends.
                const size = word === 8 ? 104 : 56;
                if ((cb >>> 0) !== size)
                {
                    host.setLastError(ERROR_BAD_LENGTH);
                    return 0;
                }
                if (buffer === 0)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                const at = wholeAddress(buffer);
                const free = freeInArena();
                const total = host.physicalMemory ?? host.arena.size;
                const used = Math.max(0, host.arena.size - free);
                peakUsed = Math.max(peakUsed, used);
                const processes = Math.max(1, host.processCount?.() ?? 1);
                const threads = Math.max(1, host.threadCount?.() ?? 1);
                host.assertWrite?.(at, size);
                guest.set32(at, size);
                if (word === 8)
                {
                    guest.set32(at + 4, 0);
                    guest.set32(at + 100, 0);
                }
                guest.setPtr(at + word, Math.floor(used / PAGE_SIZE));
                guest.setPtr(at + 2 * word, Math.floor(total / PAGE_SIZE));
                guest.setPtr(at + 3 * word, Math.floor(peakUsed / PAGE_SIZE));
                guest.setPtr(at + 4 * word, Math.floor(total / PAGE_SIZE));
                guest.setPtr(at + 5 * word, Math.floor(available(free, total) / PAGE_SIZE));
                for (let i = 6; i < 10; i++)
                {
                    guest.setPtr(at + i * word, 0); // system cache and kernel
                }
                guest.setPtr(at + 10 * word, PAGE_SIZE);
                guest.set32(at + 11 * word, 0);
                guest.set32(at + 11 * word + 4, processes);
                guest.set32(at + 11 * word + 8, threads);
                return 1;
            },
        },

        GlobalMemoryStatusEx: {
            sig: 'BOOL GlobalMemoryStatusEx(LPMEMORYSTATUSEX lpBuffer)',
            /** @param {number[]} args */
            handler: ([buffer])=>{
                const length = buffer === 0 ? 0 : guest.u32(wholeAddress(buffer));
                if (length !== MEMORYSTATUSEX_SIZE)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                writeStatus(wholeAddress(buffer), true);
                return 1;
            },
        },
    };

    /**
     * Each call's arguments as they cross to a child, and where in this
     * process the bytes it writes go back: the old protection, the region's
     * description. A NULL there stays NULL, for the child to refuse.
     *
     * @type {Record<string, (args: number[]) => { args: import('./cross-process.js').CrossArg[],
     *     into: (number | null)[] }>}
     */
    const crossing = {
        VirtualAlloc: args=>({ args, into: [] }),
        VirtualFree: args=>({ args, into: [] }),
        VirtualProtect: ([base, size, protect, old])=>({
            args: [base, size, protect, (old >>> 0) === 0 ? 0 : { out: 4 }],
            into: [null, null, null, wholeAddress(old)],
        }),
        VirtualQuery: ([address, buffer, length])=>({
            args: [address, (buffer >>> 0) === 0 ? 0
                : { out: Math.min(length >>> 0, MEMORY_BASIC_INFORMATION.SIZE) }, length],
            into: [null, wholeAddress(buffer), null],
        }),
    };

    /**
     * A virtual-memory call's Ex form: the plain one, on the running process,
     * and on a child the same call made in the child (`cross-process.js`).
     *
     * @param {'VirtualAlloc' | 'VirtualFree' | 'VirtualProtect' | 'VirtualQuery'} name
     * @param {string} sig
     */
    const inProcess = (name, sig)=>({
        sig,
        /** @param {number[]} args */
        handler: ([process, ...rest])=>{
            // With no handle table, only the pseudo-handle names a process.
            const target = host.processTarget ? host.processTarget(process,
                name === 'VirtualQuery' ? PROCESS_QUERY_INFORMATION : PROCESS_VM_OPERATION)
                : (process >>> 0) === CURRENT_PROCESS ? { here: true }
                    : { error: ERROR_INVALID_HANDLE };
            if ('error' in target)
            {
                host.setLastError(target.error);
                return 0;
            }
            if ('here' in target)
            {
                return table[name].handler(rest);
            }
            if (host.currentThread && host.setLastErrorFor)
            {
                const { args, into } = crossing[name](rest);
                const asked = askChild({ askChild: host.askChild, guest,
                    currentThread: host.currentThread, setLastErrorFor: host.setLastErrorFor },
                target.child, { call: name, args }, into);
                if (asked)
                {
                    return asked;
                }
            }
            host.divergence?.(`${name}Ex`, `process 0x${(process >>> 0).toString(16)}`
                + ' is a child the run cannot reach');
            host.setLastError(ERROR_ACCESS_DENIED);
            return 0;
        },
    });

    // The rest of the local family is the global one under another name: the
    // same heap, the same handles, the same flag values.
    return {
        ...table,
        /**
         * A live block's user value and flags, the record made when asked to
         * set one; null for an address that is no block of the heap.
         *
         * @param {number} heap @param {number} address @param {boolean} [make]
         */
        [HEAP_USER_INFO]: (heap, address, make = false)=>{
            if (address === 0 || !blockOf(heap, address))
            {
                return null;
            }
            let info = userInfo.get(address);
            if (!info && make)
            {
                info = { value: 0, flags: 0 };
                userInfo.set(address, info);
            }
            return info ?? { value: undefined, flags: 0 };
        },
        /** @param {number} size @param {number} [flags] */
        [PROCESS_ALLOCATE]: (size, flags = 0)=>Number.isSafeInteger(size) && size >= 0
            ? allocateBlock(processHeap, flags, size, 'processHeapAllocate') : 0,
        [GLOBAL_MEMORY]: globals,
        /** @param {number} address */
        [REGION]: address=>(address >= spaceTop() ? null : regionAnswer(address, regionTold, null)),
        [IMAGE_MAPPED]: imageMapped,
        [RELEASE_PART]: releasePart,
        [GUARD_PAGES]: {
            touch: touchGuard,
            /** @param {number} page @returns {boolean} */
            commitGuard: page=>virtualAlloc(page, PAGE_SIZE, MEM_COMMIT,
                PAGE_READWRITE | PAGE_GUARD, null) !== 0,
        },
        /** @type {import('./process-memory.js').PageState} */
        [PAGE_STATE]: (address, until, into)=>regionAnswer(address, pageState, into, until),
        VirtualAllocEx: {
            wholeSizes: true,
            ...inProcess('VirtualAlloc', 'LPVOID VirtualAllocEx(HANDLE hProcess, '
                + 'LPVOID lpAddress, SIZE_T dwSize, DWORD flAllocationType, DWORD flProtect)'),
        },
        /**
         * PVOID VirtualAlloc2FromApp(...): VirtualAlloc2 under the name a
         * packaged app may call, whose limits -- no executable pages without
         * the capability -- a desktop process has none of.
         */
        VirtualAlloc2FromApp: { ...table.VirtualAlloc2,
            sig: table.VirtualAlloc2.sig.replace('VirtualAlloc2', 'VirtualAlloc2FromApp'),
            /** @param {number[]} args */
            handler: args=>{
                // An app's own memory is never made executable by it.
                if ((args[4] & 0xff) >= 0x10)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                return table.VirtualAlloc2.handler(args);
            } },
        /** What MapViewOfFile3 and UnmapViewOfFile2 do to a placeholder. */
        [PLACEHOLDERS]: {
            /** Gives one up to a view: its bytes, or 0 where there is none of that size. */
            take: (/** @type {number} */ start, /** @type {number} */ bytes)=>{
                const span = placeholderAt(start, bytes)?.capacity ?? 0;
                if (span !== 0)
                {
                    release(start, start + span);
                }
                return span;
            },
            restore: reservePlaceholder,
        },
        VirtualFreeEx: {
            wholeSizes: true,
            ...inProcess('VirtualFree', 'BOOL VirtualFreeEx(HANDLE hProcess, LPVOID lpAddress, '
                + 'SIZE_T dwSize, DWORD dwFreeType)'),
        },
        VirtualProtectEx: {
            wholeSizes: true,
            ...inProcess('VirtualProtect', 'BOOL VirtualProtectEx(HANDLE hProcess, '
                + 'LPVOID lpAddress, SIZE_T dwSize, DWORD flNewProtect, PDWORD lpflOldProtect)'),
        },
        VirtualQueryEx: inProcess('VirtualQuery', 'SIZE_T VirtualQueryEx(HANDLE, LPCVOID, '
            + 'PMEMORY_BASIC_INFORMATION, SIZE_T)'),
        LocalReAlloc: {
            sig: 'HLOCAL LocalReAlloc(HLOCAL hMem, SIZE_T uBytes, UINT uFlags)',
            /** @param {number[]} args */
            handler: ([handle, bytes, flags])=>
                globals.local.reallocate(wholeAddress(handle), bytes >>> 0, flags >>> 0),
        },
        LocalLock: table.GlobalLock,
        LocalUnlock: table.GlobalUnlock,
        LocalSize: table.GlobalSize,
        LocalHandle: table.GlobalHandle,
        /** LMEM_DISCARDABLE in the local spelling. */
        LocalFlags: {
            sig: 'UINT LocalFlags(HLOCAL hMem)',
            /** @param {number[]} args */
            handler: ([handle])=>globals.local.flags(wholeAddress(handle)),
        },

        /**
         * The 16-bit heap calls, which on Win32 compact the process heap and
         * answer its largest free block -- HeapCompact's answer for it. The
         * allocator coalesces as it frees, so there is nothing to move and
         * the number is only measured.
         */
        GlobalCompact: {
            sig: 'SIZE_T GlobalCompact(DWORD dwMinFree)',
            handler: ()=>table.HeapCompact.handler([processHeap, 0]),
        },
        LocalCompact: {
            sig: 'SIZE_T LocalCompact(UINT uMinFree)',
            handler: ()=>table.HeapCompact.handler([processHeap, 0]),
        },
        LocalShrink: {
            sig: 'SIZE_T LocalShrink(HLOCAL hMem, UINT cbNewSize)',
            handler: ()=>table.HeapCompact.handler([processHeap, 0]),
        },

        /**
         * VOID RtlMoveMemory(VOID UNALIGNED *Destination, const VOID UNALIGNED
         *     *Source, SIZE_T Length), RtlZeroMemory(Destination, Length) and
         * RtlFillMemory(Destination, Length, UCHAR Fill)
         *
         * kernel32's exports of ntdll's routines, which a program imports
         * from kernel32 as often as it calls the macros of the same names.
         * The move reads the whole source before it writes, so regions that
         * overlap either way come out as memmove leaves them; the fill value
         * comes last, where memset takes it second.
         */
        RtlMoveMemory: {
            sig: 'VOID RtlMoveMemory(VOID UNALIGNED *Destination, const VOID UNALIGNED *Source, '
                + 'SIZE_T Length)',
            /** @param {number[]} args */
            handler: ([destination, source, length])=>{
                if ((length >>> 0) !== 0)
                {
                    guest.copy(wholeAddress(destination), wholeAddress(source), length >>> 0);
                }
                return 0;
            },
        },
        RtlZeroMemory: {
            sig: 'VOID RtlZeroMemory(VOID UNALIGNED *Destination, SIZE_T Length)',
            /** @param {number[]} args */
            handler: ([destination, length])=>{
                if ((length >>> 0) !== 0)
                {
                    guest.fill(wholeAddress(destination), 0, length >>> 0);
                }
                return 0;
            },
        },
        RtlFillMemory: {
            sig: 'VOID RtlFillMemory(VOID UNALIGNED *Destination, SIZE_T Length, UCHAR Fill)',
            /** @param {number[]} args */
            handler: ([destination, length, fill])=>{
                if ((length >>> 0) !== 0)
                {
                    guest.fill(wholeAddress(destination), fill & 0xff, length >>> 0);
                }
                return 0;
            },
        },
    };
}
