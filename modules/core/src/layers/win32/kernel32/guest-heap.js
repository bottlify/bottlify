/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The heap's small blocks, allocated and freed by the guest itself.
 *
 * HeapAlloc and HeapFree -- and malloc and free above them -- are the calls a
 * program makes most while it loads, and each was a crossing into the host
 * for a lookup in the host's own maps. A block of up to 4 KB is now
 * handed out and taken back by a few dozen instructions in the guest, the
 * way the heap's front end does it on Windows, and only what those do not
 * keep reaches the host: a class with nothing cached, a cache that is full, a
 * heap whose lock another thread holds, a flag they do not take, a pointer
 * they do not recognise.
 *
 * The host's rule that nothing of a heap's bookkeeping sits beside a block
 * still holds. Small blocks live in slabs of one size class each, 16 KiB
 * apart, and what the guest knows of them is out of line: a directory with a
 * word for every 16 KiB of the arena naming the slab's record, and the record
 * with a 16-bit word for each of its cells -- zero for free, and otherwise one
 * more than the bytes asked for, which is how HeapSize answers exactly. A
 * write past the end of a block reaches the next block, as it would on
 * Windows, and never a heap's own state.
 *
 * Each heap's control block (its handle, as on Windows, at a 64 KiB
 * boundary) holds a lock word and, for each class, a stack of free cells --
 * the cache the guest takes from and gives back to, the cell and the address
 * of its word in each entry. The lock is taken with `xchg`, one instruction,
 * and given back with `lock and`: on several executors both are atomics,
 * and what a thread wrote under the lock -- a cache's count, its entries --
 * is there for the thread on another executor that takes it next, where a
 * plain store of the free lock could reach that thread first on a host that
 * reorders stores (arm64), and two threads take one cell. The scheduler
 * switches threads only between instructions, so a thread
 * that finds it taken is one preempted inside a few instructions of its own;
 * it does not wait but hands its call to the host. The host touches a heap's
 * cache only while it holds the same lock, taken with one compare-and-swap:
 * threads on the process's other executors run while it does, and a lock
 * found free and not taken was another thread's the next instant. Where it
 * finds the lock taken it does not wait either, and keeps the free cells it
 * knows of beyond that cache itself: those it takes when a cache runs dry, and
 * those a full cache hands back, from which a slab whose cells are all back
 * goes back to the arena.
 *
 * A block past those sizes, to a megabyte, is the arena's own, and one freed waits on a shelf of
 * its heap's for the next of about its size (`long-blocks-guest.js`): what the routines here do
 * not take goes there first, and to the host from there.
 */

import { wholeAddress } from '../../../system/address.js';
import { assembleTo } from './code-arena.js';
import { compiledAt } from '../../../system/guest-code.js';
import { COMPILED as LONG_CODE } from './long-blocks-guest.calls.js';
import { CONTROL_BYTES } from './long-blocks-guest.js';
import { ROWS_BYTES, createLongBlocks } from './long-blocks.js';
import { CACHE, ROW, SLAB, SLAB_SHIFT, createSlabRows } from './slab-rows.js';
import { imm32 } from '../../../system/x86.js';

/**
 * How far a block of `size` bytes is zeroed where zeroes were asked for: to the end of the last
 * pointer it reaches into, as Windows leaves it (Wine's heap.c, test_heap_tail_zeroing). A
 * block's room is a multiple of eight, so that is always the block's own.
 *
 * @param {number} size @param {number} pointerBytes
 */
export const zeroedTo = (size, pointerBytes)=>Math.ceil(size / pointerBytes) * pointerBytes;

/** The largest block the guest's own path hands out. */
export const SMALL_LIMIT = 4096;

/** The cells of each size class, in bytes: at most an eighth of one up to 1 KB unused, a fifth of
 * a larger, whose sizes are what a slab of 16 KB holds 12, 10, 9, 8, 7, 6, 5 and 4 of. */
const CELL_SIZES = Object.freeze([
    8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256,
    320, 384, 448, 512, 640, 768, 896, 1024,
    1280, 1536, 1792, 2048, 2336, 2720, 3264, 4096,
]);

/**
 * Each request's class, by its size rounded up to eight bytes and divided by
 * eight: the least cell that holds it whose size is a multiple of `alignment`
 * -- a slab begins at 16 KiB, so its cells are as aligned as their size is.
 * At 16, a 64-bit process's, the classes of 8, 24, 40 and 56 go unused.
 *
 * @param {number} alignment
 */
const classesOf = alignment=>Uint8Array.from({ length: SMALL_LIMIT / 8 + 1 },
    (_, eighths)=>CELL_SIZES.findIndex(size=>size % alignment === 0
        && size >= Math.max(8, eighths * 8)));

export { CACHE, SLAB, SLAB_SHIFT } from './slab-rows.js';

/**
 * A heap's control block. The lock is 0 while free; each class keeps how
 * many cells its cache holds, its cells' size, and the cache itself -- the
 * cell's address and its word's, eight bytes an entry.
 */
export const CONTROL = Object.freeze({
    LOCK: 0x00,
    MAGIC: 0x04,
    CLASSES: 0x40,
    CLASS_SHIFT: 10,
    COUNT: 0,
    CELL: 4,
    ENTRIES: 8,
    /** The caches, and past them the shelves of `long-blocks-guest.js`. */
    SIZE: CONTROL_BYTES,
});

/** How many a dry cache is given, and a full one gives back, at once; of cells past a kilobyte, as
 * many as one slab has, or a class asked for once would hold a quarter of a megabyte. */
const REFILL = 64;
const DRAIN = 64;
const REFILLS = CELL_SIZES.map(size=>(size > 1024 ? Math.floor(SLAB / size) : REFILL));

/** Slabs taken of the arena together: each begins where 16 KiB do, and one alone leaves a gap
 * before it that no block of a heap's may be small enough for. */
const SLABS_AT_ONCE = 4;

/** `HANDED`'s places (`heap-handed.js`). */
const WHY = Object.freeze({ LOCKED: 0, CACHE: 1, FLAGS: 2, NO_BLOCK: 3, RACED: 4, CELL: 5 });

/** Where a heap's handle is aligned, as HeapCreate's are on Windows. */
const HEAP_ALIGNMENT = 0x10000;

/** Marks a live control block: 'HEAP'. */
export const HEAP_MAGIC = 0x50414548;

/** A slab's record: its heap, its cells, where it is, and a word a cell from `SIZES`. */
export const RECORD = Object.freeze({
    HEAP: 0,
    CELL: 4,
    RECIPROCAL: 8,
    BASE: 12,
    CELLS: 16,
    CLASS: 20,
    SIZES: 32,
});

/** The owner of what this file takes from the arena for itself: a heap's, as a handle is. */
export const GUEST_HEAP = Symbol('guest heap');
const OWN = GUEST_HEAP;
/** Whose a freed block on a shelf is, for a report: nobody's. */
const ON_SHELF = Symbol('freed, on a shelf');

/**
 * The guest memory the host side reads and writes.
 *
 * @typedef {Object} HeapMemory
 * @property {(address: number) => number} readU16
 * @property {(address: number) => number} readU32
 * @property {(address: number, value: number) => void} writeU16
 * @property {(address: number, value: number) => void} writeU32
 * @property {(address: number, length: number) => Uint8Array} readBytes  a copy
 * @property {(address: number, bytes: Uint8Array) => void} writeBytes
 * @property {(to: number, from: number, length: number) => void} copyBytes  memmove in place
 * @property {(address: number, value: number, length: number) => void} fillBytes
 * @property {(address: number, expected: number, value: number) => number} [compareExchangeU32]
 *     one indivisible step against other threads where the memory is shared
 * @property {(address: number, length: number) => number} [wordToWrite]
 * @property {(address: number, length: number) => void} [adopt]  both `CacheMemory`'s
 */

/**
 * @typedef {Object} HeapState
 * @property {number} handle
 * @property {number} kinds  its classes' words (`slab-rows.js`), 0 until its first slab
 */

/**
 * @typedef {Object} BlockInfo
 * @property {number} address
 * @property {number} size
 * @property {number} capacity
 * @property {any} owner
 * @property {boolean} fresh
 * @property {number} [recycledTo]
 */

/**
 * The allocator this sits in front of: the shared one over the arena
 * (`heap.js`'s `createHeapAllocator`).
 *
 * @typedef {Object} Backend
 * @property {(bytes: number, options?: number | { alignment?: number, owner?: any })
 *     => number} allocate  a number: the heap that owns it
 * @property {(address: number, bytes: number,
 *     options?: { owner?: any, reserving?: boolean, held?: boolean }) => boolean} allocateAt
 * @property {(address: number, at: number) => boolean} divide
 * @property {(address: number) => boolean} free
 * @property {(address: number) => BlockInfo | null} block
 * @property {(address: number) => BlockInfo | null} blockContaining
 * @property {(address: number) => BlockInfo | null} blockAtOrBefore
 * @property {(address: number) => BlockInfo | null} blockAbove
 * @property {() => BlockInfo | null} nextBlock
 * @property {(address: number, bytes: number, trim?: boolean) => boolean} resize
 * @property {() => { base: number, size: number }[]} freeSpans
 * @property {(owner: any) => number[]} owned
 * @property {(owner: any, header: number) => number} ownedBytes
 * @property {() => number} freeTotal
 * @property {() => number} handedTo  the first arena address never inside a block
 * @property {() => number} [dirtyTo]  where the bytes a gone process left in the arena end
 * @property {() => { blocks: number, used: number, free: number, largestFree: number }}
 *     diagnostics
 * @property {(count?: number) => { owner: any, bytes: number, blocks: number }[]} [owners]
 *     what the live blocks hold by owner, the most first
 * @property {() => void} [giveBackKept]  the frames kept backed for a heap's next blocks
 * @property {() => void} [giveBackOld]  a few of them that waited long
 * @property {() => Record<string, string | number> | null} [reserve]  what those were worth
 * @property {() => import('./guest-held.js').Cells} [cells]  what lies in the slabs
 */

/**
 * @param {{ allocator: Backend, arena: { base: number, size: number },
 *     memory: HeapMemory, alignment?: number, run?: import('./slab-rows.js').Room,
 *     kernel?: boolean }} options
 *     alignment: where every block starts, the allocator's; 16 in a 64-bit process
 */
export function createGuestHeap({ allocator, arena, memory, alignment = 8, run, kernel }){
    const CLASS_OF = classesOf(alignment);
    /** The directory's first granule starts here, at or below the arena. */
    const dirBase = Math.floor(arena.base / SLAB) * SLAB;
    const dirSpan = arena.base + arena.size - dirBase;
    const granules = Math.ceil(dirSpan / SLAB);

    /** @type {Map<number, HeapState>} */
    const heaps = new Map();
    const rows = createSlabRows({ run, from: dirBase, span: dirSpan, memory, kernel });
    /** Control blocks made before guest memory could be written. @type {number[]} */
    const unwritten = [];
    let directory = 0;
    let classMap = 0;
    let ready = false;
    /** The blocks past the cells' sizes that the guest frees and takes again. */
    const long = createLongBlocks({ allocator, memory, heaps: ()=>heaps.keys() });
    const counts = { slabs: 0, released: 0, refills: 0, drains: 0, hostAllocations: 0,
        hostFrees: 0 };

    /** @param {number} address @param {number} length */
    const zeroed = (address, length)=>{
        if (!allocator.block(address)?.fresh)
        {
            memory.fillBytes(address, 0, length);
        }
    };

    /** @param {number} hcb */
    const writeControl = hcb=>{
        zeroed(hcb, CONTROL.SIZE);
        memory.writeU32(hcb + CONTROL.MAGIC, HEAP_MAGIC);
        CELL_SIZES.forEach((size, cls)=>{
            memory.writeU32(classArea(hcb, cls) + CONTROL.CELL, size);
        });
    };

    /**
     * What the guest's routines read before their first run: the directory
     * and the class of each size, and the control blocks made so far. Guest
     * memory is written here and not at `createHeap`, which the process heap
     * reaches while the machine is being assembled.
     *
     * @returns {boolean} false when the arena had no room for them
     */
    const ensure = ()=>{
        if (ready)
        {
            return true;
        }
        directory = allocator.allocate(granules * 4, { owner: OWN });
        classMap = directory === 0 ? 0 : allocator.allocate(CLASS_OF.length, { owner: OWN });
        if (classMap === 0)
        {
            if (directory !== 0)
            {
                allocator.free(directory);
            }
            return false;
        }
        zeroed(directory, granules * 4);
        memory.writeBytes(classMap, CLASS_OF);
        const longRows = allocator.allocate(ROWS_BYTES, { owner: OWN });
        if (longRows !== 0)
        {
            zeroed(longRows, ROWS_BYTES);
            long.begin(longRows);
        }
        for (const hcb of unwritten.splice(0))
        {
            writeControl(hcb);
        }
        ready = true;
        return true;
    };

    /** @param {number} hcb @param {number} cls */
    const classArea = (hcb, cls)=>hcb + CONTROL.CLASSES + (cls << CONTROL.CLASS_SHIFT);

    /** The slab a cell that starts at `address` is in, or 0: a wide reservation may have the
     * same low word. @param {number} address */
    const slabAt = address=>rows.of(address);

    /** @param {number} slab @param {number} index */
    const slotOf = (slab, index)=>rows.get(slab + ROW.SLOTS) + index * 2;

    /** @param {number} slab @param {number} index */
    const addressOf = (slab, index)=>rows.get(slab + ROW.BASE) + index * rows.get(slab + ROW.CELL);

    /** Where a class of a heap's has its words, or 0 without room for them.
     * @param {HeapState} heap @param {number} cls */
    const kindOf = (heap, cls)=>{
        if (heap.kinds === 0)
        {
            heap.kinds = rows.kinds(CELL_SIZES.length);
        }
        return heap.kinds === 0 ? 0 : rows.kindOf(heap.kinds, cls);
    };

    /** Where slabs taken together and not given out yet lie, and how many of each taking are out.
     * @type {number[]} */
    const spare = [];
    /** By where each four begin. @type {Map<number, number>} */
    const together = new Map();
    /** Room for a slab, or 0. */
    const takeRoom = ()=>{
        let base = spare.pop() ?? 0;
        if (base === 0)
        {
            const first = allocator.allocate(SLAB * SLABS_AT_ONCE,
                { alignment: SLAB * SLABS_AT_ONCE, owner: OWN });
            if (first === 0)
            {
                // One by itself, which a full arena may have yet.
                return allocator.allocate(SLAB, { alignment: SLAB, owner: OWN });
            }
            together.set(first, 0);
            for (let at = SLABS_AT_ONCE - 1; at > 0; at--)
            {
                spare.push(first + at * SLAB);
            }
            base = first;
        }
        const first = base - base % (SLAB * SLABS_AT_ONCE);
        together.set(first, (together.get(first) ?? 0) + 1);
        return base;
    };
    /** @param {number} base */
    const giveRoom = base=>{
        const first = base - base % (SLAB * SLABS_AT_ONCE);
        const out = together.get(first);
        if (out === undefined)
        {
            allocator.free(base);
            return;
        }
        spare.push(base);
        together.set(first, out - 1);
        if (out === 1)
        {
            // All four are back: the arena's again.
            together.delete(first); // cold: once 64 KB of small blocks are all free
            for (let at = spare.length - 1; at >= 0; at--)
            {
                spare[at] >= first && spare[at] < first + SLAB * SLABS_AT_ONCE
                    && spare.splice(at, 1);
            }
            allocator.free(first);
        }
    };

    /**
     * A new slab for a heap's class: its row, or 0 when the arena or the run has no room.
     *
     * @param {HeapState} heap @param {number} cls
     * @returns {number}
     */
    const newSlab = (heap, cls)=>{
        const cellSize = CELL_SIZES[cls];
        const cells = Math.floor(SLAB / cellSize);
        const kind = kindOf(heap, cls);
        const base = kind === 0 ? 0 : takeRoom();
        if (base === 0)
        {
            return 0;
        }
        const record = allocator.allocate(RECORD.SIZES + cells * 2, { owner: OWN });
        const slab = record === 0 ? 0 : rows.add(kind, { base, slots: record + RECORD.SIZES,
            cell: cellSize, cells, heap: heap.handle, cls });
        if (slab === 0)
        {
            record !== 0 && allocator.free(record);
            giveRoom(base);
            return 0;
        }
        zeroed(record, RECORD.SIZES + cells * 2);
        memory.writeU32(record + RECORD.HEAP, heap.handle);
        memory.writeU32(record + RECORD.CELL, cellSize);
        // ceil(2^32 / size): the high word of an offset times it is the offset
        // over the size, exactly for every offset inside a slab.
        memory.writeU32(record + RECORD.RECIPROCAL, Math.ceil(2 ** 32 / cellSize) >>> 0);
        memory.writeU32(record + RECORD.BASE, base);
        memory.writeU32(record + RECORD.CELLS, cells);
        memory.writeU32(record + RECORD.CLASS, cls);
        memory.writeU32(directory + (base - dirBase) / SLAB * 4, record);
        counts.slabs++;
        return slab;
    };

    /**
     * A slab whose cells are all back with the host goes back to the arena.
     *
     * @param {number} slab
     */
    const releaseIfEmpty = slab=>{
        rows.isWhole(slab) && release(slab);
    };
    /** @param {number} slab */
    const release = slab=>{
        const base = rows.get(slab + ROW.BASE);
        const record = rows.get(slab + ROW.SLOTS) - RECORD.SIZES;
        memory.writeU32(directory + (base - dirBase) / SLAB * 4, 0);
        rows.remove(slab);
        allocator.free(record);
        giveRoom(base);
        counts.slabs--;
        counts.released++;
    };

    /**
     * A free cell in no cache, taken from the host's own: its address, or 0.
     *
     * @param {HeapState} heap @param {number} cls
     */
    const takeCell = (heap, cls)=>{
        const kind = kindOf(heap, cls);
        return kind === 0 ? 0 : rows.cell(kind)
            || (newSlab(heap, cls) === 0 ? 0 : rows.cell(kind));
    };

    /**
     * Takes the heap's lock for the host: whether it was free. What the guest's
     * `xchg` leaves there is 1 as well. A cache's count and entries are plain words, read and
     * written between a take and a give alone, the Rust's too: each take (`xchg`, this) sees what
     * was written before the give it follows (`lock and`, `unlock`), all four being atomics in
     * one order, on a host that reorders stores as on one that does not.
     *
     * @param {number} hcb
     */
    const lock = hcb=>{
        const at = hcb + CONTROL.LOCK;
        if (memory.compareExchangeU32)
        {
            return memory.compareExchangeU32(at, 0, 1) === 0;
        }
        if (memory.readU32(at) !== 0)
        {
            return false;
        }
        memory.writeU32(at, 1);
        return true;
    };
    /**
     * Gives the heap's lock back, as an atomic where the memory is shared: what
     * the host wrote under it is there before another executor finds it free.
     * The host holds it, so it holds 1 -- a routine finding it taken writes 1 too.
     *
     * @param {number} hcb
     */
    const unlock = hcb=>{
        const at = hcb + CONTROL.LOCK;
        if (memory.compareExchangeU32)
        {
            memory.compareExchangeU32(at, 1, 0);
            return;
        }
        memory.writeU32(at, 0);
    };

    /**
     * The oldest half of a full cache back to the host.
     *
     * @param {number} hcb @param {number} cls
     */
    const drain = (hcb, cls)=>{
        rows.drain(classArea(hcb, cls), DRAIN, releaseIfEmpty);
        counts.drains++;
    };

    /**
     * A dry cache given cells, while its heap's lock is free.
     *
     * @param {HeapState} heap @param {number} cls
     */
    const refill = (heap, cls)=>{
        const kind = kindOf(heap, cls);
        const area = classArea(heap.handle, cls);
        const most = REFILLS[cls];
        let more = kind !== 0;
        while (more)
        {
            // Asked again of the slab just made, where there was none to ask.
            more = rows.refill(kind, area, most) < most && newSlab(heap, cls) !== 0;
        }
        counts.refills++;
    };

    /**
     * A block for the host's own path: from the cache while the heap's lock
     * is free (filling it first when it is dry), otherwise from the cells the
     * host holds. 0 when the arena has no room.
     *
     * @param {HeapState} heap @param {number} size
     */
    const allocateSmall = (heap, size)=>{
        if (!ensure())
        {
            return 0;
        }
        const cls = CLASS_OF[(size + 7) >>> 3];
        let address = 0;
        if (lock(heap.handle))
        {
            const area = classArea(heap.handle, cls);
            if (memory.readU32(area + CONTROL.COUNT) === 0)
            {
                refill(heap, cls);
            }
            const count = memory.readU32(area + CONTROL.COUNT);
            if (count > 0)
            {
                address = memory.readU32(area + CONTROL.ENTRIES + (count - 1) * 8);
                memory.writeU32(area + CONTROL.COUNT, count - 1);
            }
            unlock(heap.handle);
        }
        if (address === 0)
        {
            address = takeCell(heap, cls);
        }
        if (address === 0)
        {
            return 0;
        }
        const slab = slabAt(address);
        memory.writeU16(slotOf(slab, rows.indexOf(slab, address)), size + 1);
        counts.hostAllocations++;
        return address;
    };

    /**
     * A live cell given back by the host's path: into its heap's cache where
     * the lock is free (half the cache handed back first when it is full),
     * otherwise to the host's own.
     *
     * @param {number} slab @param {number} index
     */
    const freeSmall = (slab, index)=>{
        const slot = slotOf(slab, index);
        if (memory.readU16(slot) === 0)
        {
            return false;
        }
        memory.writeU16(slot, 0);
        counts.hostFrees++;
        const hcb = rows.get(slab + ROW.HEAP);
        const cls = rows.get(slab + ROW.CLASS);
        if (!lock(hcb))
        {
            rows.keep(slab, index);
            releaseIfEmpty(slab);
            return true;
        }
        const area = classArea(hcb, cls);
        if (memory.readU32(area + CONTROL.COUNT) >= CACHE)
        {
            drain(hcb, cls);
        }
        const count = memory.readU32(area + CONTROL.COUNT);
        memory.writeU32(area + CONTROL.ENTRIES + count * 8, addressOf(slab, index));
        memory.writeU32(area + CONTROL.ENTRIES + count * 8 + 4, slot);
        memory.writeU32(area + CONTROL.COUNT, count + 1);
        unlock(hcb);
        return true;
    };

    /**
     * @param {number} slab @param {number} index
     * @returns {BlockInfo | null}
     */
    const blockOfCell = (slab, index)=>{
        const word = memory.readU16(slotOf(slab, index));
        return word === 0 ? null : {
            address: addressOf(slab, index),
            size: word - 1,
            capacity: rows.get(slab + ROW.CELL),
            owner: rows.get(slab + ROW.HEAP),
            fresh: false,
        };
    };

    /**
     * A guest allocation can change a slot without calling the host. Read
     * those words directly and list addresses only for an actual walk.
     *
     * @param {number} owner @param {number} header @param {number[]} [addresses]
     */
    const scanCells = (owner, header, addresses)=>{
        const heap = heaps.get(owner);
        if (!heap)
        {
            return 0;
        }
        let bytes = 0;
        for (let cls = 0; heap.kinds !== 0 && cls < CELL_SIZES.length; cls++)
        {
            for (let slab = rows.first(rows.kindOf(heap.kinds, cls)); slab !== 0;
                slab = rows.get(slab + ROW.OWN_AFTER))
            {
                const next = rows.get(slab + ROW.NEXT);
                for (let index = 0; index < next; index++)
                {
                    const word = memory.readU16(slotOf(slab, index));
                    if (word !== 0)
                    {
                        bytes += word - 1 + header;
                        addresses?.push(addressOf(slab, index));
                    }
                }
            }
        }
        return bytes;
    };

    /**
     * What lies in the slabs, by bytes: cells the program has, those in the caches, those its
     * slabs hold free; and how many slabs give out less than a quarter. cold: a report's
     */
    const cellsHeld = ()=>{
        const held = { slabs: 0, bytes: 0, live: 0, cached: 0, free: 0, sparse: 0 };
        // cold: a report's
        for (const [hcb, heap] of heaps)
        {
            for (let cls = 0; heap.kinds !== 0 && cls < CELL_SIZES.length; cls++)
            {
                const cached = memory.readU32(classArea(hcb, cls) + CONTROL.COUNT)
                    * CELL_SIZES[cls];
                held.cached += cached;
                held.live -= cached;
                for (let slab = rows.first(rows.kindOf(heap.kinds, cls)); slab !== 0;
                    slab = rows.get(slab + ROW.OWN_AFTER))
                {
                    const cells = rows.get(slab + ROW.CELLS);
                    const out = rows.get(slab + ROW.NEXT) - rows.get(slab + ROW.FREED);
                    held.slabs++;
                    held.bytes += SLAB;
                    held.live += out * CELL_SIZES[cls];
                    held.free += (cells - out) * CELL_SIZES[cls];
                    held.sparse += out * 4 < cells ? 1 : 0;
                }
            }
        }
        return held;
    };

    /** A block of the arena's, as the guest left it. @param {number} address */
    const blockOfArena = address=>{
        const known = long.block(address);
        return known === undefined ? allocator.block(address) : known;
    };

    /** What `whyHanded` found the size of. */
    let handedBytes = 0;
    const guestHeap = {
        /**
         * Why the guest's routine handed a HeapAlloc or a HeapFree over, as things are now: the
         * place of the reason in `HANDED` (`heap-handed.js`), or -1 for a block past its sizes.
         * Its bytes are `handedBytes`'s until the next.
         *
         * @param {boolean} freed @param {number} of  the heap, or 0 for a free that takes a block
         *     of any @param {number} flags
         * @param {number} value  the bytes asked for, or the block
         */
        whyHanded(freed, of, flags, value){
            const slab = freed ? slabAt(value) : 0;
            const heap = of === 0 && slab !== 0 ? rows.get(slab + ROW.HEAP) : of;
            handedBytes = freed ? slab === 0 ? blockOfArena(value)?.size ?? 0 : 0 : value;
            if (handedBytes > SMALL_LIMIT)
            {
                return -1;
            }
            if (!freed && (flags & ~ALLOC_FLAGS) !== 0)
            {
                return WHY.FLAGS;
            }
            if (!ready || !heaps.has(heap) || freed && slab === 0)
            {
                return WHY.NO_BLOCK;
            }
            const cls = freed ? rows.get(slab + ROW.CLASS) : CLASS_OF[(value + 7) >>> 3];
            const count = memory.readU32(classArea(heap, cls) + CONTROL.COUNT);
            return memory.readU32(heap + CONTROL.LOCK) !== 0 ? WHY.LOCKED
                : count === (freed ? CACHE : 0) ? WHY.CACHE : WHY.RACED;
        },
        /**
         * The same of a block made another size, of no block and of no bytes: those are an
         * allocation's and a free's. Its bytes are the larger of the two sizes.
         *
         * @param {number} heap @param {number} block @param {number} bytes
         */
        whyResized(heap, block, bytes){
            if (block === 0 || bytes === 0)
            {
                return guestHeap.whyHanded(block !== 0, heap, 0, block === 0 ? bytes : block);
            }
            const slab = slabAt(block);
            handedBytes = Math.max(bytes, slab === 0 ? blockOfArena(block)?.size ?? 0 : 0);
            return handedBytes > SMALL_LIMIT ? -1 : slab === 0 ? WHY.NO_BLOCK
                : bytes > rows.get(slab + ROW.CELL) ? WHY.CELL : WHY.RACED;
        },
        handedBytes: ()=>handedBytes,
        /**
         * A heap: its control block's address, which is its handle. 0 when
         * the arena has no room.
         */
        createHeap(){
            const hcb = allocator.allocate(CONTROL.SIZE,
                { alignment: HEAP_ALIGNMENT, owner: OWN });
            if (hcb === 0)
            {
                return 0;
            }
            heaps.set(hcb, { handle: hcb, kinds: 0 });
            if (ready)
            {
                writeControl(hcb);
            }
            else
            {
                unwritten.push(hcb);
            }
            return hcb;
        },

        /** Every small block of the heap goes with it, and so does its handle. @param {number} hcb */
        destroyHeap(hcb){
            const heap = heaps.get(hcb);
            if (heap === undefined)
            {
                return false;
            }
            for (let cls = 0; heap.kinds !== 0 && cls < CELL_SIZES.length; cls++)
            {
                const kind = rows.kindOf(heap.kinds, cls);
                for (let slab = rows.first(kind); slab !== 0; slab = rows.first(kind))
                {
                    release(slab);
                }
            }
            heap.kinds !== 0 && rows.giveKinds(heap.kinds);
            long.drop(hcb);
            if (ready)
            {
                memory.writeU32(hcb + CONTROL.MAGIC, 0);
            }
            else
            {
                unwritten.splice(unwritten.indexOf(hcb), 1);
            }
            heaps.delete(hcb);
            allocator.free(hcb);
            return true;
        },

        /** @param {number} handle */
        isHeap: handle=>heaps.has(handle >>> 0),

        /** Every heap, in the order they were made. */
        list: ()=>[...heaps.keys()],

        /**
         * The allocator every host path goes through: the arena's own, with
         * the small blocks of a heap's owner taken here and every block of
         * either kind found, sized and freed by whichever holds it.
         *
         * A handle alone asks for the heap's natural alignment.
         * @returns {Backend & { guestHeap: object,
         *     allocate: (bytes: number, heap: number) => number }}
         */
        wrap(){
            return {
                guestHeap,
                allocate(bytes, options){
                    // Not before the routines are placed: until then guest memory
                    // may not be there to write a cell's word into, and nothing in
                    // the guest takes a cell back.
                    const handle = typeof options === 'number';
                    const owner = handle ? options : options?.owner;
                    const heap = ready && bytes <= SMALL_LIMIT ? heaps.get(owner) : undefined;
                    if (heap && (handle || (options?.alignment ?? alignment) <= alignment))
                    {
                        const address = allocateSmall(heap, bytes);
                        if (address !== 0)
                        {
                            return address;
                        }
                    }
                    let address = allocator.allocate(bytes, options);
                    if (address === 0 && long.clear())
                    {
                        address = allocator.allocate(bytes, options);
                    }
                    if (address !== 0 && ready && heaps.has(owner))
                    {
                        long.placed(owner, address, bytes);
                        long.layAhead(owner, bytes);
                    }
                    return address;
                },
                allocateAt: (address, bytes, options)=>
                    allocator.allocateAt(address, bytes, options)
                    || long.clear() && allocator.allocateAt(address, bytes, options),
                free(address){
                    const at = wholeAddress(address);
                    const slab = slabAt(at);
                    return slab !== 0 ? freeSmall(slab, rows.indexOf(slab, at))
                        : long.take(at) && allocator.free(at);
                },
                divide: (address, at)=>allocator.divide(address, at),
                block(address){
                    const at = wholeAddress(address);
                    const slab = slabAt(at);
                    return slab !== 0 ? blockOfCell(slab, rows.indexOf(slab, at))
                        : blockOfArena(at);
                },
                blockContaining: address=>allocator.blockContaining(address),
                blockAtOrBefore: address=>allocator.blockAtOrBefore(address),
                blockAbove(address){
                    const block = allocator.blockAbove(address);
                    return block !== null && long.isFree(block.address)
                        ? { ...block, owner: ON_SHELF } : block; // cold: the same
                },
                nextBlock: ()=>allocator.nextBlock(),
                resize(address, bytes, trim = false){
                    const at = wholeAddress(address);
                    const slab = slabAt(at);
                    if (slab === 0)
                    {
                        const block = blockOfArena(at);
                        if (block === null || !long.take(at))
                        {
                            return false;
                        }
                        const isDone = allocator.resize(at, bytes, trim);
                        heaps.has(block.owner) && long.placed(block.owner, at, block.size);
                        return isDone;
                    }
                    const slot = slotOf(slab, rows.indexOf(slab, at));
                    if (bytes > rows.get(slab + ROW.CELL) || memory.readU16(slot) === 0)
                    {
                        return false;
                    }
                    memory.writeU16(slot, bytes + 1);
                    return true;
                },
                freeSpans: ()=>allocator.freeSpans(),
                owned(owner){
                    long.settle(owner);
                    const own = allocator.owned(owner);
                    scanCells(owner, 0, own);
                    return own;
                },
                ownedBytes(owner, header){
                    long.settle(owner);
                    return allocator.ownedBytes(owner, header) + scanCells(owner, header);
                },
                freeTotal: ()=>allocator.freeTotal() + long.freeBytes(),
                handedTo: ()=>allocator.handedTo(),
                dirtyTo: ()=>allocator.dirtyTo?.() ?? arena.base,
                diagnostics(){
                    const arenas = allocator.diagnostics();
                    const shelves = long.diagnostics();
                    return { ...arenas, blocks: arenas.blocks - shelves.onShelves,
                        used: arenas.used - shelves.bytesOnShelves,
                        free: arenas.free + shelves.bytesOnShelves, byKernel: rows.byKernel,
                        refills: counts.refills, drains: counts.drains, long: shelves };
                },
                owners: count=>allocator.owners?.(count) ?? [],
                giveBackKept(){
                    long.clear();
                    allocator.giveBackKept?.();
                },
                giveBackOld(){
                    long.rested();
                    allocator.giveBackOld?.();
                },
                reserve: ()=>allocator.reserve?.() ?? null,
                cells: ()=>cellsHeld(),
            };
        },

        /**
         * Where the guest's routines find what they read, the directory and
         * the class map written first; null when the arena had no room.
         *
         * @returns {Placement | null}
         */
        placement(){
            return ensure() ? { dirBase, dirSpan, directory, classMap, longRows: long.rows() }
                : null;
        },

        cells: ()=>cellsHeld(),

        diagnostics(){
            let cached = 0;
            if (ready)
            {
                for (const hcb of heaps.keys())
                {
                    for (let cls = 0; cls < CELL_SIZES.length; cls++)
                    {
                        cached += memory.readU32(classArea(hcb, cls) + CONTROL.COUNT);
                    }
                }
            }
            return { heaps: heaps.size, cached, byKernel: rows.byKernel, ...counts };
        },
    };
    return guestHeap;
}

/**
 * What a routine is compiled against.
 *
 * @typedef {Object} Placement
 * @property {number} dirBase    The address the directory's first word covers.
 * @property {number} dirSpan    The bytes it covers from there.
 * @property {number} directory  The directory: a record's address a granule, or 0.
 * @property {number} classMap   A size's class, at its size in eighths rounded up.
 * @property {number} longRows   The rows of `long-blocks-guest.js`, or 0 with no room for them.
 */

/** @typedef {'longAlloc' | 'longFree' | 'longSize' | 'longReAlloc' | 'longMalloc' | 'longCalloc'
 *     | 'longFreeOfC' | 'longMsize' | 'longRealloc'} LongName */

/**
 * The code of `long-blocks-guest.js` a routine here goes to with what it does not take.
 *
 * @param {Placement} p @param {LongName} name @param {32 | 64} bits @param {number} at
 * @param {number} trap @param {number} [heap]  the C runtime's
 */
export function longBlockCode(p, name, bits, at, trap, heap = 0){
    const compiled = /** @type {import('../../../system/guest-code.js').CompiledGuestCode} */ (
        LONG_CODE[name].at(bits));
    /** @type {Record<string, number>} */
    const held = { ROWS: p.longRows, ARENA_FROM: p.dirBase, ARENA_BYTES: p.dirSpan,
        DIRECTORY: p.directory, CLASS_MAP: p.classMap, RUNTIME_HEAP: heap };
    const code = compiledAt(compiled, at, trap, Object.fromEntries(
        Object.keys(compiled.tables ?? {}).map(table=>[table, held[table]]))); // cold: once placed
    return { code, jump: /** @type {number} */ (compiled.host) }; // cold: once placed
}

/**
 * A routine of this file and after it the code for what it hands over, whose own way out is the
 * trap: the i386, laid at `at`.
 *
 * @param {(p: Placement, at: number, trap: number) => Uint8Array} front
 * @param {LongName} name @param {number} [heap]
 * @returns {(p: Placement, at: number, trap: number) => Uint8Array}
 */
export const beforeLong = (front, name, heap)=>(p, at, trap)=>{
    if (p.longRows === 0)
    {
        return front(p, at, trap);
    }
    const bytes = front(p, at, trap).length;
    const { code } = longBlockCode(p, name, 32, at + bytes, trap, heap);
    const both = new Uint8Array(bytes + code.length); // cold: once placed
    both.set(front(p, at, at + bytes));
    both.set(code, bytes);
    return both;
};


const JZ = [0x0f, 0x84];
const JNZ = [0x0f, 0x85];
const JB = [0x0f, 0x82];
const JAE = [0x0f, 0x83];
const JBE = [0x0f, 0x86];
const JA = [0x0f, 0x87];

/** @typedef {import('./code-arena.js').Piece} Piece */

/**
 * EAX a pointer: ECX its slab's record, EDX its cell's index and ESI the pointer, pushed first --
 * or `bad`, which pops ESI, for anything that is not the start of a cell. Read before the lock, by
 * a thread the pointer may have come to with none: a directory word or a record not seen yet is
 * zeros, which is `bad`, the host's. The record of a slab there before is not seen for it: each
 * place is worked out of the pointer, and arm64 too keeps loads that hang on one another in order.
 *
 * @param {Placement} p @returns {Piece[]}
 */
function locate(p){
    return [
        [0x56],                                              // push esi
        [0x89, 0xc6],                                        // mov esi, eax
        [0x8d, 0x88, ...imm32(-p.dirBase)],                  // lea ecx, [eax - dirBase]
        [0x81, 0xf9, ...imm32(p.dirSpan)],                   // cmp ecx, dirSpan
        { jump: JAE, to: 'bad' },
        [0xc1, 0xe9, SLAB_SHIFT],                            // shr ecx, 14
        [0x8b, 0x0c, 0x8d, ...imm32(p.directory)],           // mov ecx, [directory + ecx*4]
        [0x85, 0xc9],                                        // test ecx, ecx
        { jump: JZ, to: 'bad' },
        [0x2b, 0x41, RECORD.BASE],                           // sub eax, [ecx + base]
        [0xf7, 0x61, RECORD.RECIPROCAL],                     // mul dword [ecx + reciprocal]
        [0x3b, 0x51, RECORD.CELLS],                          // cmp edx, [ecx + cells]
        { jump: JAE, to: 'bad' },
        [0x89, 0xd0],                                        // mov eax, edx
        [0x0f, 0xaf, 0x41, RECORD.CELL],                     // imul eax, [ecx + cell]
        [0x03, 0x41, RECORD.BASE],                           // add eax, [ecx + base]
        [0x39, 0xf0],                                        // cmp eax, esi
        { jump: JNZ, to: 'bad' },
    ];
}

/**
 * Allocation, EDX the control block and ECX the size (at most SMALL_LIMIT):
 * a cell off its class's cache under the heap's lock, its word written, and
 * zeroed when `zero` says so; to the trap when the lock is taken or the cache
 * is empty.
 *
 * @param {Placement} p
 * @param {'flag' | 'always' | 'never'} zero  `flag`: when the flags word at
 *     [esp + 8] on entry has HEAP_ZERO_MEMORY
 * @param {number} pop  The bytes `ret` takes off.
 * @returns {Piece[]}
 */
function allocBody(p, zero, pop){
    const ret = pop === 0 ? [0xc3] : [0xc2, pop, 0];
    return [
        [0x56],                                              // push esi
        [0x89, 0xce],                                        // mov esi, ecx
        [0x83, 0xc1, 0x07],                                  // add ecx, 7
        [0xc1, 0xe9, 0x03],                                  // shr ecx, 3
        [0x0f, 0xb6, 0x81, ...imm32(p.classMap)],            // movzx eax, byte [classMap + ecx]
        [0xc1, 0xe0, CONTROL.CLASS_SHIFT],                   // shl eax, 10
        [0x8d, 0x44, 0x02, CONTROL.CLASSES],                 // lea eax, [edx + eax + classes]
        [0xb9, ...imm32(1)],                                 // mov ecx, 1
        [0x87, 0x0a],                                        // xchg [edx], ecx: the lock
        [0x85, 0xc9],                                        // test ecx, ecx
        { jump: JNZ, to: 'busy' },
        [0x8b, 0x08],                                        // mov ecx, [eax]: the count
        [0x83, 0xe9, 0x01],                                  // sub ecx, 1
        { jump: JB, to: 'empty' },
        [0x89, 0x08],                                        // mov [eax], ecx
        [0x53],                                              // push ebx
        [0x8d, 0x5c, 0xc8, CONTROL.ENTRIES],                 // lea ebx, [eax + ecx*8 + entries]
        [0x8d, 0x4e, 0x01],                                  // lea ecx, [esi + 1]: its word
        [0x8b, 0x03],                                        // mov eax, [ebx]: the cell
        [0x8b, 0x5b, 0x04],                                  // mov ebx, [ebx + 4]: its word's
        [0x66, 0x89, 0x0b],                                  // mov [ebx], cx
        [0x5b],                                              // pop ebx
        [0xf0, 0x83, 0x22, 0x00],                            // lock and dword [edx], 0: unlocked
        ...zero === 'flag' ? [
            [0xf6, 0x44, 0x24, 0x0c, 0x08],                  // test byte [esp + 12], 8
            { jump: JNZ, to: 'zero' },
        ] : zero === 'always' ? [{ jump: [0xe9], to: 'zero' }] : [],
        [0x5e],                                              // pop esi
        ret,
        ...zero === 'never' ? [] : [
            'zero',
            [0x57],                                          // push edi
            [0x89, 0xc7],                                    // mov edi, eax
            [0x89, 0xc2],                                    // mov edx, eax
            [0x8d, 0x4e, 0x03],                              // lea ecx, [esi + 3]: `zeroedTo`
            [0xc1, 0xe9, 0x02],                              // shr ecx, 2
            [0x31, 0xc0],                                    // xor eax, eax
            [0xf3, 0xab],                                    // rep stosd
            [0x89, 0xd0],                                    // mov eax, edx
            [0x5f],                                          // pop edi
            [0x5e],                                          // pop esi
            ret,
        ],
        'empty',
        [0xf0, 0x83, 0x22, 0x00],                            // lock and dword [edx], 0
        'busy',
        [0x5e],                                              // pop esi
    ];
}

/**
 * The flags HeapAlloc's own path takes: HEAP_NO_SERIALIZE (the lock is cheap
 * enough to take anyway), HEAP_GENERATE_EXCEPTIONS (it never fails, the host
 * does) and HEAP_ZERO_MEMORY.
 */
const ALLOC_FLAGS = 0x1 | 0x4 | 0x8;
/** And HeapReAlloc's: those and HEAP_REALLOC_IN_PLACE_ONLY. */
const REALLOC_FLAGS = ALLOC_FLAGS | 0x10;

/**
 * LPVOID HeapAlloc(HANDLE hHeap, DWORD dwFlags, SIZE_T dwBytes), as guest
 * code. The handle is taken when it is inside the arena and its block says it
 * is a heap.
 *
 *     mov edx, [esp+4]            ; the heap
 *     mov ecx, [esp+12]           ; the size
 *     test dword [esp+8], ~flags  ; a flag this path does not take
 *     jnz slow
 *     cmp ecx, 4096
 *     ja slow
 *     lea eax, [edx - arena]      ; a handle whose block lies in the arena
 *     cmp eax, span - control
 *     ja slow
 *     cmp dword [edx+4], 'HEAP'
 *     jne slow
 *     ...                         ; allocBody
 *   slow:
 *     jmp <heap-alloc>
 *
 * @param {Placement} p @param {number} at @param {number} trap
 */
export function heapAllocCode(p, at, trap){
    return assembleTo([
        [0x8b, 0x54, 0x24, 0x04],                            // mov edx, [esp + 4]
        [0x8b, 0x4c, 0x24, 0x0c],                            // mov ecx, [esp + 12]
        [0xf7, 0x44, 0x24, 0x08, ...imm32(~ALLOC_FLAGS)],    // test dword [esp + 8], ~flags
        { jump: JNZ, to: 'slow' },
        [0x81, 0xf9, ...imm32(SMALL_LIMIT)],                 // cmp ecx, 4096
        { jump: JA, to: 'slow' },
        [0x8d, 0x82, ...imm32(-p.dirBase)],                  // lea eax, [edx - dirBase]
        [0x3d, ...imm32(p.dirSpan - CONTROL.SIZE)],          // cmp eax, dirSpan - control
        { jump: JA, to: 'slow' },
        [0x81, 0x7a, CONTROL.MAGIC, ...imm32(HEAP_MAGIC)],   // cmp dword [edx + 4], 'HEAP'
        { jump: JNZ, to: 'slow' },
        ...allocBody(p, 'flag', 12),
    ], at, trap);
}

/**
 * void *malloc(size_t size) on a heap known when it is placed.
 *
 * @param {Placement} p @param {number} at @param {number} trap @param {number} heap
 */
export function mallocCode(p, at, trap, heap){
    return assembleTo([
        [0x8b, 0x4c, 0x24, 0x04],                            // mov ecx, [esp + 4]
        [0x81, 0xf9, ...imm32(SMALL_LIMIT)],                 // cmp ecx, 4096
        { jump: JA, to: 'slow' },
        [0xba, ...imm32(heap)],                              // mov edx, heap
        ...allocBody(p, 'never', 0),
    ], at, trap);
}

/**
 * void *calloc(size_t count, size_t size): the product, at most 4 KB
 * and not past 32 bits, zeroed.
 *
 * @param {Placement} p @param {number} at @param {number} trap @param {number} heap
 */
export function callocCode(p, at, trap, heap){
    return assembleTo([
        [0x8b, 0x44, 0x24, 0x04],                            // mov eax, [esp + 4]
        [0xf7, 0x64, 0x24, 0x08],                            // mul dword [esp + 8]
        { jump: JB, to: 'slow' },                            // jc: past 32 bits
        [0x3d, ...imm32(SMALL_LIMIT)],                       // cmp eax, 4096
        { jump: JA, to: 'slow' },
        [0x89, 0xc1],                                        // mov ecx, eax
        [0xba, ...imm32(heap)],                              // mov edx, heap
        ...allocBody(p, 'always', 0),
    ], at, trap);
}

/**
 * The cell located (ECX, EDX, ESI pushed) given back under its heap's lock,
 * EBX the heap: its word cleared and it pushed onto its class's cache. A cell
 * already free, a cache already full, and a lock another thread holds are
 * the host's.
 *
 * @param {number} pop  What `ret` takes off.
 * @param {boolean} answer  Whether the caller is told TRUE.
 * @returns {Piece[]}
 */
function freeBody(pop, answer){
    const ret = pop === 0 ? [0xc3] : [0xc2, pop, 0];
    return [
        [0x8d, 0x54, 0x51, RECORD.SIZES],                    // lea edx, [ecx + edx*2 + sizes]
        [0xb8, ...imm32(1)],                                 // mov eax, 1
        [0x87, 0x03],                                        // xchg [ebx], eax: the lock
        [0x85, 0xc0],                                        // test eax, eax
        { jump: JNZ, to: 'held' },
        [0x66, 0x83, 0x3a, 0x00],                            // cmp word [edx], 0
        { jump: JZ, to: 'unlock' },
        [0x0f, 0xb6, 0x41, RECORD.CLASS],                    // movzx eax, byte [ecx + class]
        [0xc1, 0xe0, CONTROL.CLASS_SHIFT],                   // shl eax, 10
        [0x8d, 0x44, 0x03, CONTROL.CLASSES],                 // lea eax, [ebx + eax + classes]
        [0x8b, 0x08],                                        // mov ecx, [eax]: the count
        [0x83, 0xf9, CACHE],                                 // cmp ecx, 127
        { jump: JAE, to: 'unlock' },
        [0x66, 0xc7, 0x02, 0x00, 0x00],                      // mov word [edx], 0
        [0x89, 0x74, 0xc8, CONTROL.ENTRIES],                 // mov [eax + ecx*8 + 8], esi
        [0x89, 0x54, 0xc8, CONTROL.ENTRIES + 4],             // mov [eax + ecx*8 + 12], edx
        [0x41],                                              // inc ecx
        [0x89, 0x08],                                        // mov [eax], ecx
        [0xf0, 0x83, 0x23, 0x00],                            // lock and dword [ebx], 0: unlocked
        [0x5b],                                              // pop ebx
        [0x5e],                                              // pop esi
        'done',
        ...answer ? [[0xb8, ...imm32(1)]] : [],              // mov eax, 1
        ret,
        'unlock',
        [0xf0, 0x83, 0x23, 0x00],                            // lock and dword [ebx], 0
        'held',
        [0x5b],                                              // pop ebx
        'bad',
        [0x5e],                                              // pop esi
    ];
}

/**
 * BOOL HeapFree(HANDLE hHeap, DWORD dwFlags, LPVOID lpMem), as guest code: a
 * null pointer is TRUE, a cell of this heap is taken back, anything else is
 * the host's.
 *
 * @param {Placement} p @param {number} at @param {number} trap
 */
export function heapFreeCode(p, at, trap){
    return assembleTo([
        [0x8b, 0x44, 0x24, 0x0c],                            // mov eax, [esp + 12]
        [0x85, 0xc0],                                        // test eax, eax
        { jump: JZ, to: 'done' },
        ...locate(p),
        [0x53],                                              // push ebx
        [0x8b, 0x19],                                        // mov ebx, [ecx + heap]
        [0x3b, 0x5c, 0x24, 0x0c],                            // cmp ebx, [esp + 12]: the heap
        { jump: JNZ, to: 'held' },
        ...freeBody(12, true),
    ], at, trap);
}

/**
 * void free(void *block): a cell of any heap, as the host's free takes any
 * block.
 *
 * @param {Placement} p @param {number} at @param {number} trap
 */
export function freeCode(p, at, trap){
    return assembleTo([
        [0x8b, 0x44, 0x24, 0x04],                            // mov eax, [esp + 4]
        [0x85, 0xc0],                                        // test eax, eax
        { jump: JZ, to: 'done' },
        ...locate(p),
        [0x53],                                              // push ebx
        [0x8b, 0x19],                                        // mov ebx, [ecx + heap]
        ...freeBody(0, false),
    ], at, trap);
}

/**
 * The size of the live cell located, in EAX; a free one is the host's.
 *
 * @param {number} pop
 * @returns {Piece[]}
 */
function sizeBody(pop){
    return [
        [0x0f, 0xb7, 0x44, 0x51, RECORD.SIZES],              // movzx eax, word [ecx+edx*2+sizes]
        [0x85, 0xc0],                                        // test eax, eax
        { jump: JZ, to: 'bad' },
        [0x48],                                              // dec eax
        [0x5e],                                              // pop esi
        pop === 0 ? [0xc3] : [0xc2, pop, 0],
        'bad',
        [0x5e],                                              // pop esi
    ];
}

/**
 * SIZE_T HeapSize(HANDLE hHeap, DWORD dwFlags, LPCVOID lpMem), as guest code.
 *
 * @param {Placement} p @param {number} at @param {number} trap
 */
export function heapSizeCode(p, at, trap){
    return assembleTo([
        [0x8b, 0x44, 0x24, 0x0c],                            // mov eax, [esp + 12]
        ...locate(p),
        [0x8b, 0x01],                                        // mov eax, [ecx + heap]
        [0x3b, 0x44, 0x24, 0x08],                            // cmp eax, [esp + 8]: the heap
        { jump: JNZ, to: 'bad' },
        ...sizeBody(12),
    ], at, trap);
}

/**
 * size_t _msize(void *block): a cell of any heap.
 *
 * @param {Placement} p @param {number} at @param {number} trap
 */
export function msizeCode(p, at, trap){
    return assembleTo([
        [0x8b, 0x44, 0x24, 0x04],                            // mov eax, [esp + 4]
        ...locate(p),
        ...sizeBody(0),
    ], at, trap);
}

/**
 * A live cell located, resized in place to the size in EAX (at most its
 * cell): its word rewritten, and with `zeroFlag` the bytes it gains zeroed
 * when the flags word there has HEAP_ZERO_MEMORY. Answers the pointer.
 *
 * @param {number} pop
 * @param {number | null} zeroFlag  The flags word's offset from ESP once EBX
 *     and EDI are pushed too, or null for none.
 * @returns {Piece[]}
 */
function resizeBody(pop, zeroFlag){
    return [
        [0x3b, 0x41, RECORD.CELL],                           // cmp eax, [ecx + cell]
        { jump: JA, to: 'bad' },
        [0x53],                                              // push ebx
        [0x57],                                              // push edi
        [0x8d, 0x5c, 0x51, RECORD.SIZES],                    // lea ebx, [ecx + edx*2 + sizes]
        [0x0f, 0xb7, 0x13],                                  // movzx edx, word [ebx]
        [0x85, 0xd2],                                        // test edx, edx
        { jump: JZ, to: 'free' },
        [0x8d, 0x7a, 0xff],                                  // lea edi, [edx - 1]: the old size
        [0x8d, 0x48, 0x01],                                  // lea ecx, [eax + 1]: the new word
        [0x66, 0x89, 0x0b],                                  // mov [ebx], cx
        ...zeroFlag === null ? [] : [
            [0xf6, 0x44, 0x24, zeroFlag, 0x08],              // test byte [esp + flags], 8
            { jump: JZ, to: 'resized' },
            [0x39, 0xf8],                                    // cmp eax, edi
            { jump: JBE, to: 'resized' },
            [0x8d, 0x48, 0x03],                              // lea ecx, [eax + 3]
            [0x83, 0xe1, 0xfc],                              // and ecx, -4: `zeroedTo`
            [0x29, 0xf9],                                    // sub ecx, edi: what it gained
            [0x01, 0xf7],                                    // add edi, esi: from the old end
            [0x31, 0xc0],                                    // xor eax, eax
            [0xf3, 0xaa],                                    // rep stosb
        ],
        'resized',
        [0x89, 0xf0],                                        // mov eax, esi
        [0x5f],                                              // pop edi
        [0x5b],                                              // pop ebx
        [0x5e],                                              // pop esi
        pop === 0 ? [0xc3] : [0xc2, pop, 0],
        'free',
        [0x5f],                                              // pop edi
        [0x5b],                                              // pop ebx
        'bad',
        [0x5e],                                              // pop esi
    ];
}

/**
 * LPVOID HeapReAlloc(HANDLE hHeap, DWORD dwFlags, LPVOID lpMem, SIZE_T dwBytes),
 * as guest code: a size that fits the block's cell is answered in place, with
 * or without HEAP_REALLOC_IN_PLACE_ONLY; one that does not moves, which is the
 * host's.
 *
 * @param {Placement} p @param {number} at @param {number} trap
 */
export function heapReAllocCode(p, at, trap){
    return assembleTo([
        [0xf7, 0x44, 0x24, 0x08, ...imm32(~REALLOC_FLAGS)],  // test dword [esp + 8], ~flags
        { jump: JNZ, to: 'slow' },
        [0x8b, 0x44, 0x24, 0x0c],                            // mov eax, [esp + 12]
        ...locate(p),
        [0x8b, 0x01],                                        // mov eax, [ecx + heap]
        [0x3b, 0x44, 0x24, 0x08],                            // cmp eax, [esp + 8]: the heap
        { jump: JNZ, to: 'bad' },
        [0x8b, 0x44, 0x24, 0x14],                            // mov eax, [esp + 20]: the size
        ...resizeBody(16, 0x14),
    ], at, trap);
}

/**
 * void *realloc(void *block, size_t size): in place when the size fits the
 * block's cell; a null block, a size of zero and a move are the host's.
 *
 * @param {Placement} p @param {number} at @param {number} trap
 */
export function reallocCode(p, at, trap){
    return assembleTo([
        [0x8b, 0x44, 0x24, 0x04],                            // mov eax, [esp + 4]
        [0x85, 0xc0],                                        // test eax, eax
        { jump: JZ, to: 'slow' },
        [0x83, 0x7c, 0x24, 0x08, 0x00],                      // cmp dword [esp + 8], 0
        { jump: JZ, to: 'slow' },
        ...locate(p),
        [0x8b, 0x44, 0x24, 0x0c],                            // mov eax, [esp + 12]: the size
        ...resizeBody(0, null),
    ], at, trap);
}

/**
 * GlobalAlloc as guest code: the process heap's HeapAlloc, as on Windows NT,
 * with GMEM_ZEROINIT turned into HEAP_ZERO_MEMORY; a request for no bytes,
 * which the host answers with a block of one, and a moveable one, which is an
 * entry of the host's handle table (`moveable.js`), are the host's. A main
 * thread that allocates and frees a few thousand times a second, on another
 * executor, waited each time for the process's executor to answer.
 *
 *     mov eax, [esp+8]            ; bytes
 *     test eax, eax
 *     jz slow
 *     mov ecx, [esp+4]
 *     test cl, GMEM_MOVEABLE
 *     jnz slow
 *     and ecx, GMEM_ZEROINIT
 *     shr ecx, 3                  ; HEAP_ZERO_MEMORY
 *     push eax
 *     push ecx
 *     push heap
 *     call alloc                  ; the guest's HeapAlloc
 *     ret 8
 *   slow:
 *     jmp trap
 *
 * @param {number} at  where the code lands @param {number} trap  the host's GlobalAlloc
 * @param {number} heap  the process heap @param {number} alloc  the guest's HeapAlloc
 * @returns {Uint8Array}
 */
export function globalAllocCode(at, trap, heap, alloc){
    const slow = 38;
    return new Uint8Array([
        0x8b, 0x44, 0x24, 0x08,                              // 0: mov eax, [esp+8]
        0x85, 0xc0,                                          // 4: test eax, eax
        0x74, slow - 8,                                      // 6: jz slow
        0x8b, 0x4c, 0x24, 0x04,                              // 8: mov ecx, [esp+4]
        0xf6, 0xc1, 0x02,                                    // 12: test cl, GMEM_MOVEABLE
        0x75, slow - 17,                                     // 15: jnz slow
        0x83, 0xe1, 0x40,                                    // 17: and ecx, GMEM_ZEROINIT
        0xc1, 0xe9, 0x03,                                    // 20: shr ecx, 3
        0x50,                                                // 23: push eax
        0x51,                                                // 24: push ecx
        0x68, ...imm32(heap),                                // 25: push heap
        0xe8, ...imm32(alloc - (at + 35)),                   // 30: call alloc
        0xc2, 0x08, 0x00,                                    // 35: ret 8
        0xe9, ...imm32(trap - (at + slow + 5)),              // 38: jmp trap
    ]);
}

/**
 * GlobalFree as guest code: the process heap's HeapFree, answered NULL when it
 * took the block back; a moveable handle (an entry of the host's table, four
 * past an alignment of eight) and a block it does not take -- another heap's,
 * or not a block -- go to the host's GlobalFree as the call was made, which
 * frees any block and answers a failure with the handle back.
 *
 *     mov eax, [esp+4]
 *     test eax, eax
 *     jz none                     ; NULL: NULL
 *     test al, 4
 *     jnz slow                    ; a moveable handle
 *     push eax
 *     push 0
 *     push heap
 *     call free                   ; the guest's HeapFree
 *     test eax, eax
 *     jz slow
 *   none:
 *     xor eax, eax
 *     ret 4
 *   slow:
 *     jmp trap
 *
 * @param {number} at  where the code lands @param {number} trap  the host's GlobalFree
 * @param {number} heap  the process heap @param {number} free  the guest's HeapFree
 * @returns {Uint8Array}
 */
export function globalFreeCode(at, trap, heap, free){
    const none = 29;
    const slow = 34;
    return new Uint8Array([
        0x8b, 0x44, 0x24, 0x04,                              // 0: mov eax, [esp+4]
        0x85, 0xc0,                                          // 4: test eax, eax
        0x74, none - 8,                                      // 6: jz none
        0xa8, 0x04,                                          // 8: test al, 4
        0x75, slow - 12,                                     // 10: jnz slow
        0x50,                                                // 12: push eax
        0x6a, 0x00,                                          // 13: push 0
        0x68, ...imm32(heap),                                // 15: push heap
        0xe8, ...imm32(free - (at + 25)),                    // 20: call free
        0x85, 0xc0,                                          // 25: test eax, eax
        0x74, slow - 29,                                     // 27: jz slow
        0x31, 0xc0,                                          // 29: xor eax, eax
        0xc2, 0x04, 0x00,                                    // 31: ret 4
        0xe9, ...imm32(trap - (at + slow + 5)),              // 34: jmp trap
    ]);
}
