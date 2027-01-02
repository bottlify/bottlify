/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { imageHeaders } from './image-protection.fixture.js';
import { createWriteClock } from '../../cpu/internal/write-clock.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../../../tools/fixtures/allocation.mjs';
import { longCall } from '../common/long-call.fixture.js';
import { accessorsOver } from '../common/guest.fixture.js';
import { testRun } from '../../cpu/testing.fixture.js';
import { createGuest } from '../common/guest.js';
import {
    CODE, GUARD_PAGES, IMAGE_MAPPED, PAGE_STATE, PROCESS_ALLOCATE, RELEASE_PART, TABLES,
    createAddressIndex, createHeapAllocator, createHeapFunctions, freeRunEnd, heapRunEnd,
    memoryBasicInformation,
} from './heap.js';
import { createPageRun } from './process-memory.js';
import { argBytesOf } from '../../../system/signature.js';
import { GUEST_HEAP, createGuestHeap } from './guest-heap.js';

const HEAP_ZERO_MEMORY = 0x8;
const HEAP_REALLOC_IN_PLACE_ONLY = 0x10;
const MEM_COMMIT = 0x1000;
const MEM_RESERVE = 0x2000;
const MEM_DECOMMIT = 0x4000;
const MEM_RESET = 0x80000;
const MEM_TOP_DOWN = 0x100000;
const ERROR_INVALID_ADDRESS = 487;
const MEM_RELEASE = 0x8000;
const INVALID_SIZE = 0xffffffff;
const PAGE_SIZE = 4096;
const MEM_FREE = 0x10000;
const MEM_PRIVATE = 0x20000;
const PAGE_NOACCESS = 0x01;
/** `lpMaximumApplicationAddress`: where a free gap with nothing above it ends. */
const USER_ADDRESS_SPACE_TOP = 0x7fff0000;
const ERROR_INVALID_PARAMETER = 87;
/** Offsets into MEMORY_BASIC_INFORMATION, matching heap.js's own layout. */
const MBI = {
    BaseAddress: 0, AllocationBase: 4, AllocationProtect: 8, RegionSize: 12,
    State: 16, Protect: 20, Type: 24, SIZE: 28,
};
/** Where Windows may begin a reservation, and so where this one may too. */
const GRANULARITY = 64 * 1024;
const GMEM_MOVEABLE = 0x0002;
const GMEM_ZEROINIT = 0x0040;
const GMEM_MODIFY = 0x0080;
const GMEM_DISCARDABLE = 0x0100;
const GMEM_DDESHARE = 0x2000;

const ARENA = { base: 0x1000, size: 0x4000 };
/** For the VirtualAlloc tests: room for several whole allocation granules. */
const RESERVING_ARENA = { base: GRANULARITY, size: 4 * GRANULARITY };

/**
 * Guest memory, as the engine's own is: zero until something writes.
 *
 * The fixture holds that premise rather than contradicting it, because it is
 * what the allocator's zeroing rests on -- a pre-dirtied arena would describe a
 * machine this engine does not have. What a previous owner left behind is
 * produced the way a program produces it, by writing into a block and giving it
 * back, which is what `dirty` below does.
 *
 * `written` counts the bytes the host put into guest memory, because a memset
 * that never crosses is the whole point of not zeroing what is already zero.
 * It is split by how they got there: `copied` came through a buffer built on
 * the host, `filled` went into the guest's own memory in place.
 */
function fakeHost(arena = ARENA, size = arena.base + arena.size, pointerSize = /** @type {4 | 8} */ (4)){
    const bytes = new Uint8Array(size);
    let copied = 0;
    let filled = 0;
    const memory = accessorsOver(bytes);
    /** @type {(address: number, length: number) => void} what a test is told of each write */
    let told = ()=>{};
    /** @param {number} address @param {number} length  a write carried across from the host */
    const copy = (address, length)=>{
        copied += length;
        told(address, length);
    };
    const guest = createGuest({
        ...memory,
        writeU8: (address, value)=>{
            copy(address, 1);
            memory.writeU8(address, value);
        },
        writeU16: (address, value)=>{
            copy(address, 2);
            memory.writeU16(address, value);
        },
        writeU32: (address, value)=>{
            copy(address, 4);
            memory.writeU32(address, value);
        },
        writeBytes: (address, data)=>{
            copy(address, data.length);
            memory.writeBytes(address, data);
        },
        fillBytes: (address, value, length)=>{
            filled += length;
            told(address, length);
            memory.fillBytes(address, value, length);
        },
    }, pointerSize);

    return {
        bytes,
        arena,
        written: ()=>copied + filled,
        copied: ()=>copied,
        filled: ()=>filled,
        /**
         * The program writing into memory it was given: straight into the
         * buffer, because the host is not the one doing it.
         *
         * @param {number} address @param {number} length
         */
        dirty(address, length){
            bytes.fill(0xaa, address, address + length);
        },
        guest,
        setLastError: ()=>{},
        /**
         * A test's bytes put in memory as the program's, no write of the host's.
         *
         * @param {number} address @param {Uint8Array} data
         */
        writeMemory(address, data){
            bytes.set(data, address);
        },
        /**
         * What each host write reaches, told as it is made, as cork's watch is.
         *
         * @param {(address: number, length: number) => void} tell
         */
        onWrite(tell){
            told = tell;
        },
    };
}

function setup(arena = ARENA){
    const host = fakeHost(arena);
    return { host, fns: createHeapFunctions(host) };
}

/**
 * A host whose `regionAt`/`nextRegionAfter` answer from a fixed list of
 * mapped spans -- the shape VirtualQuery needs from the memory layer,
 * without pulling that layer in.
 *
 * @param {{ base: number, size: number, kind?: string }[]} regions
 */
function regionHost(regions, pointerSize = /** @type {4 | 8} */ (4)){
    // Back distant images separately. Reserved regions have no backing bytes.
    let top = ARENA.base + ARENA.size;
    for (const region of regions)
    {
        if (region.base < 2 ** 32 && region.kind !== 'reserved')
        {
            top = Math.max(top, region.base + region.size);
        }
    }
    const host = fakeHost(ARENA, top, pointerSize);
    for (const { base, size } of regions)
    {
        if (base >= 2 ** 32)
        {
            const high = accessorsOver(new Uint8Array(size), [], base, base);
            const { contiguous, u16, u32 } = host.guest;
            const above = (/** @type {number} */ address)=>
                address >= base && address < base + size;
            host.guest.contiguous = (address, length)=>(above(address)
                ? high.contiguous(address, length) : contiguous(address, length));
            host.guest.u16 = at=>(above(at) ? high.readU16(at) : u16(at));
            host.guest.u32 = at=>(above(at) ? high.readU32(at) : u32(at));
        }
    }
    return {
        ...host,
        /** @param {number} address */
        regionAt: address=>
            regions.find(region=>address >= region.base && address < region.base + region.size)
                ?? null,
        /** @param {number} address */
        nextRegionAfter: address=>{
            /** @type {{ base: number, size: number } | null} */
            let closest = null;
            for (const region of regions)
            {
                if (region.base > address && (!closest || region.base < closest.base))
                {
                    closest = region;
                }
            }
            return closest;
        },
    };
}

/** @param {Uint8Array} bytes @param {number} value */
const all = (bytes, value)=>bytes.every(byte=>byte === value);

test('the allocator hands out eight-byte-aligned blocks that do not overlap', ()=>{
    const allocator = createHeapAllocator(ARENA);

    const first = allocator.allocate(1);
    const second = allocator.allocate(17);
    const third = allocator.allocate(8);

    for (const address of [first, second, third])
    {
        assert.equal(address % 8, 0, 'malloc-grade alignment is part of the contract');
        assert.ok(address >= ARENA.base && address < ARENA.base + ARENA.size);
    }
    assert.ok(second >= first + 8, 'a one-byte request still occupies a whole block');
    assert.ok(third >= second + 24, '17 bytes round up to 24, not to 17');
});

test('an allocation that does not fit is refused rather than thrown', ()=>{
    const allocator = createHeapAllocator(ARENA);

    assert.equal(allocator.allocate(ARENA.size + 1), 0);
    assert.equal(allocator.allocate(0xffffffff), 0);
    assert.ok(allocator.allocate(64) !== 0, 'the arena is still usable afterwards');
});

test('freed neighbours coalesce, so the space comes back as one span', ()=>{
    const allocator = createHeapAllocator(ARENA);

    const first = allocator.allocate(0x800);
    const second = allocator.allocate(0x800);
    allocator.allocate(0x800);

    assert.ok(allocator.free(first));
    assert.ok(allocator.free(second));

    // Without coalescing this fits nowhere: the two spans are 0x800 each.
    assert.equal(allocator.allocate(0x1000), first);
});

test('freeing something that was never allocated says so instead of corrupting the map', ()=>{
    const allocator = createHeapAllocator(ARENA);
    const address = allocator.allocate(32);

    assert.equal(allocator.free(address + 4), false, 'the interior of a block is not a block');
    assert.equal(allocator.free(ARENA.base + ARENA.size), false);
    assert.equal(allocator.free(address), true);
    assert.equal(allocator.free(address), false, 'the second free finds nothing');
    assert.equal(allocator.block(address), null);
});

test('a block freed between two free neighbours becomes one span with both', ()=>{
    const allocator = createHeapAllocator(ARENA);

    const first = allocator.allocate(0x400);
    const second = allocator.allocate(0x400);
    const third = allocator.allocate(0x400);
    allocator.allocate(0x400);

    assert.ok(allocator.free(first));
    assert.ok(allocator.free(third));
    assert.ok(allocator.free(second));

    assert.equal(allocator.allocate(0xc00), first, 'three neighbours came back as one');
    assert.equal(allocator.diagnostics().blocks, 2);
});

test('the same requests yield the same addresses, whatever the heap has been through', ()=>{
    /** @param {ReturnType<typeof createHeapAllocator>} allocator */
    const exercise = allocator=>{
        /** @type {number[]} */
        const out = [];
        /** @type {number[]} */
        const held = [];
        let seed = 7;
        for (let i = 0; i < 2000; i++)
        {
            seed = (seed * 1103515245 + 12345) >>> 0;
            const address = allocator.allocate(1 + (seed >>> 8) % 300);
            out.push(address);
            held.push(address);
            if ((seed & 3) === 0 && held.length > 0)
            {
                allocator.free(/** @type {number} */ (held.splice((seed >>> 4) % held.length, 1)[0]));
            }
        }
        return out;
    };
    const arena = { base: 0x10000, size: 0x100000 };
    assert.deepEqual(exercise(createHeapAllocator(arena)), exercise(createHeapAllocator(arena)));
});

test('an allocation costs the same in a heap of a hundred thousand blocks as in an empty one', t=>{
    // What a program pays for a block once it has loaded a level, where every
    // free list walked in order and every map deleted from grew with the
    // heap: at a hundred thousand live blocks an allocation of sixteen bytes
    // and its free were measured at two hundred microseconds together.
    const allocator = createHeapAllocator({ base: 0x10000000, size: 0x30000000 });
    const held = [];
    let seed = 12345;
    for (let i = 0; i < 200000; i++)
    {
        seed = (seed * 1103515245 + 12345) >>> 0;
        held.push(allocator.allocate(16 + (seed >>> 8) % 500));
    }
    for (let i = 0; i < held.length; i += 2)
    {
        allocator.free(held[i]);
    }
    const PAIRS = 20000;
    const started = process.hrtime.bigint();
    for (let i = 0; i < PAIRS; i++)
    {
        allocator.free(allocator.allocate(16));
    }
    const perPair = Number(process.hrtime.bigint() - started) / PAIRS;
    t.diagnostic(
        `allocate and free among 100000 live blocks: ${(perPair / 1000).toFixed(2)} us a pair`);
    assert.ok(perPair < 50_000, `${perPair} ns a pair is a walk over the heap, not a lookup`);
    assert.equal(allocator.diagnostics().blocks, 100000);
});

test('a block allocated and freed makes its record and nothing beside it', async()=>{
    // A level's load frees and allocates in thousands a second: its spans, its frames kept and
    // its place by address made some two hundred bytes more each time.
    const heap = createHeapAllocator({ base: 0x10000, size: 0x7ff00000, back: ()=>true,
        unback(){}, clean: ()=>true });
    const options = { owner: 7 };
    const held = Array.from({ length: 300 }, (_, k)=>heap.allocate(100 + k * 40, options));
    let step = 0;
    for (const bytes of [100, 5000, 180_000])
    {
        const made = await bytesPerCall(()=>{
            const at = step++ % held.length;
            heap.free(held[at]);
            held[at] = heap.allocate(bytes, options);
        });
        assert.ok(made < 100, `${bytes} bytes: ${made} made`);
    }
});

test('handing the same address out and back many times does not grow the allocator', ()=>{
    // The maps by address are never deleted from -- see the allocator -- so
    // they are rebuilt once the entries that went away outnumber the ones
    // that are there. Everything has to keep working across that.
    const allocator = createHeapAllocator({ base: 0x10000, size: 0x100000 });
    const kept = allocator.allocate(64);
    const neighbour = allocator.allocate(64);
    let address = 0;
    for (let i = 0; i < 70000; i++)
    {
        const next = allocator.allocate(64);
        assert.ok(address === 0 || next === address, 'the same span answers every time');
        address = next;
        assert.ok(allocator.free(next));
    }
    assert.equal(allocator.block(kept)?.size, 64, 'a block that stayed is still found');
    assert.equal(allocator.block(address), null, 'a block that went is not');
    assert.ok(allocator.free(neighbour));
    assert.ok(allocator.free(kept));
    assert.equal(allocator.allocate(0x100000), 0x10000,
        'and everything coalesced back to one span');
});

test('a sliver too small for any block is never handed out', ()=>{
    // An arena that starts off the alignment leaves four bytes in front of
    // its first block, and the tail can end the same way. They coalesce with
    // a neighbour that is freed, and until then nobody gets them.
    const allocator = createHeapAllocator({ base: 0x1004, size: 0x20 });

    assert.equal(allocator.allocate(8), 0x1008);
    assert.equal(allocator.allocate(8), 0x1010);
    assert.equal(allocator.allocate(8), 0x1018);
    assert.equal(allocator.allocate(8), 0, 'eight bytes are left, in two slivers of four');
    assert.ok(allocator.free(0x1018));
    assert.equal(allocator.diagnostics().largestFree, 12,
        'the tail sliver came back with its neighbour');
    assert.equal(allocator.allocate(8), 0x1018);
});

test('the allocator honours a coarser alignment than its default', ()=>{
    const allocator = createHeapAllocator({ base: 0x1004, size: 0x8000 });

    const address = allocator.allocate(1, { alignment: PAGE_SIZE });

    assert.equal(address % PAGE_SIZE, 0);
    assert.ok(address >= 0x1004, 'padding comes out of the arena, not before it');
});

test('an arena split at 4 GiB hands out past it only what is asked there, whole', ()=>{
    // A 64-bit space's arena: below 4 GiB what every heap comes out of, past it 12 GiB.
    const allocator = createHeapAllocator({ base: 0xc000000, size: 2 ** 34 - 0xc000000,
        split: 2 ** 32 });
    const small = allocator.allocate(64);
    assert.ok(small > 0 && small < 2 ** 32, 'a block stays below the split');
    const far = allocator.allocate(512 * 2 ** 20, { reserving: true, past: true,
        alignment: GRANULARITY });
    assert.equal(far, 2 ** 32, 'past the split, its lowest place, the address whole');
    const second = allocator.allocate(512 * 2 ** 20, { reserving: true, past: true,
        alignment: GRANULARITY });
    assert.equal(second, 2 ** 32 + 512 * 2 ** 20);
    assert.equal(allocator.allocate(12 * 2 ** 30, { reserving: true, past: true }), 0,
        'what is left past the split is less than 12 GiB');
    assert.ok(allocator.free(far) && allocator.free(second));
    assert.equal(allocator.allocate(12 * 2 ** 30, { reserving: true, past: true }), 2 ** 32,
        'freed past the split, the spans coalesce to 12 GiB again, its own size class');
    assert.equal(allocator.allocate(2 ** 32 - 0xc000000 + 0x10000, { reserving: true }), 0,
        'no span crosses the split: below it, no more than up to 4 GiB');
});

test('a 64-bit VirtualAlloc of 256 MiB or more reserves past 4 GiB, commits and frees there',
    ()=>{
        /** @type {[number, number][]} */
        const backed = [];
        const arena = { base: 0x100000, size: 2 ** 34 - 0x100000, split: 2 ** 32 };
        const host = { ...fakeHost(arena, 0x200000, 8), pointerSize: 8,
            back: (/** @type {number} */ from, /** @type {number} */ to)=>{
                backed.push([from, to]);
                return true;
            } };
        const fns = createHeapFunctions(host);
        // As the bridge hands a 64-bit caller's arguments: an address whole, its high halves.
        /** @param {number[]} args */
        const call = args=>Object.assign(args, { high: args.map(arg=>Math.floor(arg / 2 ** 32)) });
        const span = 512 * 2 ** 20;
        const base = fns.VirtualAlloc.handler(call([0, span, MEM_RESERVE, 4]));
        assert.equal(base, 2 ** 32, 'past 4 GiB, whole');
        const page = base + 3 * PAGE_SIZE;
        assert.equal(fns.VirtualAlloc.handler(call([page, 0x10000, MEM_COMMIT, 4])), page,
            'a commit inside it, at its whole address');
        assert.deepEqual(backed.at(-1), [page, page + 0x10000], 'its pages held where they are');
        const small = fns.VirtualAlloc.handler(call([0, 0x10000, MEM_RESERVE, 4]));
        assert.ok(small > 0 && small < 2 ** 32, 'a small one below');
        const buffer = 0x100000;
        const view = new DataView(host.bytes.buffer);
        assert.equal(fns.VirtualQuery.handler(call([page, buffer, 48])), 48);
        assert.equal(Number(view.getBigUint64(buffer, true)), page);
        assert.equal(Number(view.getBigUint64(buffer + 8, true)), base, 'its reservation\'s base');
        assert.equal(view.getUint32(buffer + 32, true), MEM_COMMIT);
        assert.equal(fns.VirtualFree.handler(call([base, 0, MEM_RELEASE])), 1,
            'released by its whole base');
        assert.equal(fns.VirtualQuery.handler(call([page, buffer, 48])), 48);
        assert.equal(view.getUint32(buffer + 32, true), MEM_FREE);
    });

test('GetProcessHeap answers with one handle for the life of the process', ()=>{
    const { fns } = setup();

    const heap = fns.GetProcessHeap.handler();

    assert.ok(heap !== 0);
    assert.equal(fns.GetProcessHeap.handler(), heap);
});

test('the allocator must know the guest heap whose handles it is given', ()=>{
    const host = fakeHost();
    const arena = host.arena;
    const allocator = createHeapAllocator(arena);
    const memory = accessorsOver(host.bytes);
    const guestHeap = createGuestHeap({ allocator, arena, memory });
    const other = createGuestHeap({ allocator, arena, memory });
    for (const wrong of [undefined, allocator, other.wrap()])
    {
        assert.throws(()=>createHeapFunctions({ ...host, guestHeap, allocator: wrong }),
            /guest heap allocator/);
    }
    const wrapped = Object.create(guestHeap.wrap());
    const fns = createHeapFunctions({ ...host, guestHeap, allocator: wrapped });
    const heap = fns.GetProcessHeap.handler();
    const at = fns[PROCESS_ALLOCATE](27);
    assert.ok(at);
    assert.equal(fns.HeapSize.handler([heap, 0, at]), 27);
    assert.equal(fns.HeapFree.handler([heap, 0, at]), 1);
});

test('a system allocation belongs to the process heap and honours its flags', ()=>{
    const { host, fns } = setup();
    const heap = fns.GetProcessHeap.handler();
    assert.equal(fns[PROCESS_ALLOCATE](-1), 0);
    const block = fns[PROCESS_ALLOCATE](27);
    assert.ok(block);
    assert.equal(fns.HeapSize.handler([heap, 0, block]), 27);
    host.dirty(block, 27);
    assert.equal(fns.HeapFree.handler([heap, 0, block]), 1);
    const clean = fns[PROCESS_ALLOCATE](27, HEAP_ZERO_MEMORY);
    assert.equal(clean, block);
    assert.ok(all(host.bytes.subarray(clean, clean + 27), 0));
    assert.equal(fns.HeapFree.handler([heap, 0, clean]), 1);
});

test('HeapSize reports what was asked for, not what was reserved', ()=>{
    const { fns } = setup();
    const heap = fns.GetProcessHeap.handler();

    const address = fns.HeapAlloc.handler([heap, 0, 17]);

    assert.equal(address % 8, 0);
    assert.equal(fns.HeapSize.handler([heap, 0, address]), 17,
        'a program that copies HeapSize bytes must not read into its neighbour');
});

test('HEAP_ZERO_MEMORY zeroes the memory it hands over', ()=>{
    const { host, fns } = setup();
    const heap = fns.GetProcessHeap.handler();

    const clean = fns.HeapAlloc.handler([heap, HEAP_ZERO_MEMORY, 64]);
    assert.ok(all(host.bytes.subarray(clean, clean + 64), 0),
        'the flag is the whole reason a program passes it');
    assert.equal(host.written(), 0,
        'arena nobody has had is zero already, and a memset over it is time the program pays');
});

test('a block of zeroes is zero to the end of its last pointer, whoever hands it over', ()=>{
    // Wine's heap.c, test_heap_tail_zeroing: the bytes past an odd size are read as Windows
    // leaves them, zero too.
    for (const width of /** @type {const} */ ([4, 8]))
    {
        const host = fakeHost({ base: ARENA.base, size: 0x100000 }, undefined, width);
        const fns = /** @type {Record<string, any>} */ (createHeapFunctions(host));
        const heap = fns.GetProcessHeap.handler();
        /** @type {Record<string, (size: number) => number>} */
        const ways = {
            HeapAlloc: size=>fns.HeapAlloc.handler([heap, HEAP_ZERO_MEMORY, size]),
            GlobalAlloc: size=>fns.GlobalAlloc.handler([GMEM_ZEROINIT, size]),
            LocalAlloc: size=>fns.LocalAlloc.handler([GMEM_ZEROINIT, size]),
            'HeapReAlloc in place': size=>fns.HeapReAlloc.handler([heap, HEAP_ZERO_MEMORY,
                fns.HeapAlloc.handler([heap, 0, size - 1]), size]),
            'HeapReAlloc elsewhere': size=>{
                const from = fns.HeapAlloc.handler([heap, 0, 1]);
                fns.HeapAlloc.handler([heap, 0, 1]);
                return fns.HeapReAlloc.handler([heap, HEAP_ZERO_MEMORY, from, size]);
            },
        };
        for (const [name, allocate] of Object.entries(ways))
        {
            for (const size of [3, 17, 1025, 4097, 8193, 16385])
            {
                const whole = Math.ceil(size / width) * width;
                const dirty = fns.HeapAlloc.handler([heap, 0, whole]);
                assert.ok(dirty !== 0);
                host.dirty(dirty, whole);
                fns.HeapFree.handler([heap, 0, dirty]);
                const at = allocate(size);
                assert.ok(at !== 0);
                // What it grew from is the program's; the last byte is asked for in every way.
                assert.deepEqual([...host.bytes.subarray(at + size - 1, at + whole)],
                    new Array(whole - size + 1).fill(0), `${name}, ${size}, ${width * 8} bits`);
            }
        }
    }
});

test('memory handed out again does not carry the last owner\'s data into this one', ()=>{
    const { host, fns } = setup();
    const heap = fns.GetProcessHeap.handler();

    const first = fns.HeapAlloc.handler([heap, HEAP_ZERO_MEMORY, 64]);
    host.dirty(first, 64);
    assert.equal(fns.HeapFree.handler([heap, 0, first]), 1);

    const again = fns.HeapAlloc.handler([heap, HEAP_ZERO_MEMORY, 64]);
    assert.equal(again, first, 'the same memory comes back');
    assert.ok(all(host.bytes.subarray(again, again + 64), 0),
        'this is the case a lazy zeroing must not get wrong: it is a data leak');
    assert.equal(host.written(), 64, 'and it is paid for exactly once');
});

test('a recycled block is cleared in place, with no buffer of zeroes to copy', ()=>{
    // The clearing that has to happen is a whole block, inside the program's
    // own call: building the zeroes on the host first would allocate the block
    // again, have the runtime zero that, and copy it across.
    const { host, fns } = setup();
    const heap = fns.GetProcessHeap.handler();

    const first = fns.HeapAlloc.handler([heap, 0, 1024]);
    host.dirty(first, 1024);
    assert.equal(fns.HeapFree.handler([heap, 0, first]), 1);

    const again = fns.HeapAlloc.handler([heap, HEAP_ZERO_MEMORY, 1024]);
    assert.ok(all(host.bytes.subarray(again, again + 1024), 0));
    assert.equal(host.filled(), 1024, 'cleared as a fill of the memory the guest already has');
    assert.equal(host.copied(), 0, 'and nothing was carried across from the host');
});

test('HeapAlloc returns NULL when the arena cannot fit the request', ()=>{
    const { fns } = setup();
    const heap = fns.GetProcessHeap.handler();

    assert.equal(fns.HeapAlloc.handler([heap, 0, ARENA.size * 2]), 0);
    assert.equal(fns.HeapAlloc.handler([0x1234, 0, 16]), 0, 'an unknown heap allocates nothing');
});

test('HeapFree refuses a pointer it did not hand out', ()=>{
    const { fns } = setup();
    const heap = fns.GetProcessHeap.handler();
    const address = fns.HeapAlloc.handler([heap, 0, 32]);

    assert.equal(fns.HeapFree.handler([heap, 0, address + 8]), 0);
    assert.equal(fns.HeapFree.handler([heap, 0, ARENA.base + ARENA.size]), 0);
    assert.equal(fns.HeapFree.handler([heap, 0, address]), 1);
    assert.equal(fns.HeapFree.handler([heap, 0, address]), 0, 'a double free is a failure');
});

test('HeapSize of a freed block fails rather than answering a stale size', ()=>{
    const { fns } = setup();
    const heap = fns.GetProcessHeap.handler();
    const address = fns.HeapAlloc.handler([heap, 0, 40]);

    fns.HeapFree.handler([heap, 0, address]);

    assert.equal(fns.HeapSize.handler([heap, 0, address]), INVALID_SIZE);
});

test('a block belongs to the heap it came from', ()=>{
    const { fns } = setup();
    const processHeap = fns.GetProcessHeap.handler();
    const other = fns.HeapCreate.handler();
    const address = fns.HeapAlloc.handler([other, 0, 32]);

    assert.notEqual(other, processHeap);
    assert.equal(fns.HeapFree.handler([processHeap, 0, address]), 0);
    assert.equal(fns.HeapSize.handler([processHeap, 0, address]), INVALID_SIZE);
    assert.equal(fns.HeapFree.handler([other, 0, address]), 1);
});

test('HeapReAlloc that has to move carries the contents across', ()=>{
    const { host, fns } = setup();
    const heap = fns.GetProcessHeap.handler();
    const address = fns.HeapAlloc.handler([heap, 0, 64]);
    host.writeMemory(address, new Uint8Array(64).fill(0x5a));
    // Pins the block: growing in place would run into this one.
    fns.HeapAlloc.handler([heap, 0, 64]);

    const moved = fns.HeapReAlloc.handler([heap, 0, address, 0x400]);

    assert.notEqual(moved, address, 'the block cannot grow where it stands');
    assert.ok(all(host.bytes.subarray(moved, moved + 64), 0x5a));
    assert.equal(fns.HeapSize.handler([heap, 0, moved]), 0x400);
    assert.equal(fns.HeapSize.handler([heap, 0, address]), INVALID_SIZE,
        'the old block is released, not leaked');
});

test('HeapReAlloc that shrinks keeps the pointer and the surviving contents', ()=>{
    const { host, fns } = setup();
    const heap = fns.GetProcessHeap.handler();
    const address = fns.HeapAlloc.handler([heap, 0, 0x400]);
    host.writeMemory(address, new Uint8Array(0x400).fill(0x3c));

    const smaller = fns.HeapReAlloc.handler([heap, 0, address, 16]);

    assert.equal(smaller, address);
    assert.equal(fns.HeapSize.handler([heap, 0, address]), 16);
    assert.ok(all(host.bytes.subarray(address, address + 16), 0x3c));
});

test('HEAP_REALLOC_IN_PLACE_ONLY fails instead of moving, and leaves the block alone', ()=>{
    const { fns } = setup();
    const heap = fns.GetProcessHeap.handler();
    const address = fns.HeapAlloc.handler([heap, 0, 64]);
    fns.HeapAlloc.handler([heap, 0, 64]);

    const result = fns.HeapReAlloc.handler([heap, HEAP_REALLOC_IN_PLACE_ONLY, address, 0x400]);

    assert.equal(result, 0);
    assert.equal(fns.HeapSize.handler([heap, 0, address]), 64,
        'a failed HeapReAlloc must not disturb what the caller still owns');
});

test('HEAP_ZERO_MEMORY on HeapReAlloc zeroes only the part that is new', ()=>{
    const { host, fns } = setup();
    const heap = fns.GetProcessHeap.handler();

    // Grown in place: 17 bytes reserve 24, so the last 7 are already there.
    const stays = fns.HeapAlloc.handler([heap, 0, 17]);
    host.writeMemory(stays, new Uint8Array(17).fill(0x11));
    assert.equal(fns.HeapReAlloc.handler([heap, HEAP_ZERO_MEMORY, stays, 24]), stays);
    assert.ok(all(host.bytes.subarray(stays, stays + 17), 0x11));
    assert.ok(all(host.bytes.subarray(stays + 17, stays + 24), 0));

    // Grown by moving: the extension lands on memory somebody else dirtied.
    const moves = fns.HeapAlloc.handler([heap, 0, 64]);
    host.writeMemory(moves, new Uint8Array(64).fill(0x22));
    fns.HeapAlloc.handler([heap, 0, 64]);
    const grown = fns.HeapReAlloc.handler([heap, HEAP_ZERO_MEMORY, moves, 0x200]);
    assert.ok(all(host.bytes.subarray(grown, grown + 64), 0x22));
    assert.ok(all(host.bytes.subarray(grown + 64, grown + 0x200), 0));
});

test('HeapDestroy releases every block the heap held', ()=>{
    const { fns } = setup();
    const heap = fns.HeapCreate.handler();
    const first = fns.HeapAlloc.handler([heap, 0, 0x1000]);
    const second = fns.HeapAlloc.handler([heap, 0, 0x1000]);

    assert.equal(fns.HeapDestroy.handler([heap]), 1);

    assert.equal(fns.HeapSize.handler([heap, 0, first]), INVALID_SIZE);
    assert.equal(fns.HeapAlloc.handler([heap, 0, 16]), 0, 'a destroyed heap allocates nothing');
    assert.ok(second !== 0);

    // The space is back: this only fits if both blocks were returned.
    const process = fns.GetProcessHeap.handler();
    assert.notEqual(fns.HeapAlloc.handler([process, 0, 0x2000]), 0);
});

test('the process heap cannot be destroyed out from under the program', ()=>{
    const { fns } = setup();
    const heap = fns.GetProcessHeap.handler();
    const address = fns.HeapAlloc.handler([heap, 0, 32]);

    assert.equal(fns.HeapDestroy.handler([heap]), 0);
    assert.equal(fns.HeapSize.handler([heap, 0, address]), 32);
});

test('a heap turns the low-fragmentation heap on once and reports it, as Wine\'s heap test has it',
    ()=>{
        const ERROR_GEN_FAILURE = 31;
        const ERROR_INSUFFICIENT_BUFFER = 122;
        const ERROR_NOACCESS = 998;
        const HEAP_NO_SERIALIZE = 0x1;
        /** @type {number[]} */
        const errors = [];
        const host = { ...fakeHost(), setLastError: (/** @type {number} */ e)=>errors.push(e) };
        const fns = createHeapFunctions(host);
        const view = new DataView(host.bytes.buffer);
        const INFO = 0x10;
        const SIZE = 0x20;
        /** @param {number} heap @param {number} length */
        const query = (heap, length)=>
            fns.HeapQueryInformation.handler([heap, 0, INFO, length, SIZE]);
        /** @param {number} heap @param {number} value */
        const set = (heap, value)=>{
            view.setUint32(INFO, value, true);
            return fns.HeapSetInformation.handler([heap, 0, INFO, 4]);
        };

        const heap = fns.HeapCreate.handler([0, 0, 0]);
        assert.equal(query(heap, 4), 1);
        assert.equal(view.getUint32(INFO, true), 0, 'not on to begin with');
        assert.equal(view.getUint32(SIZE, true), 4);
        assert.equal(query(heap, 0), 0);
        assert.equal(errors.at(-1), ERROR_INSUFFICIENT_BUFFER);
        assert.equal(query(0, 4), 0, 'no heap');
        assert.equal(errors.at(-1), ERROR_NOACCESS);

        assert.equal(set(heap, 2), 1);
        assert.equal(query(heap, 4), 1);
        assert.equal(view.getUint32(INFO, true), 2);
        assert.equal(set(heap, 0), 0, 'and cannot be undone');
        assert.equal(errors.at(-1), ERROR_GEN_FAILURE);

        const unserialized = fns.HeapCreate.handler([HEAP_NO_SERIALIZE, 0, 0]);
        assert.equal(set(unserialized, 2), 0);
        assert.equal(errors.at(-1), ERROR_INVALID_PARAMETER);

        const HeapEnableTerminationOnCorruption = 1;
        assert.equal(fns.HeapSetInformation.handler([0, HeapEnableTerminationOnCorruption, 0, 0]),
            1, 'asked of no heap in particular, as a runtime asks at startup');
        assert.equal(argBytesOf(fns.HeapSetInformation), 16);
        assert.equal(argBytesOf(fns.HeapQueryInformation), 20);
    });

test('VirtualAlloc commits granular, zeroed memory', ()=>{
    const { host, fns } = setup(RESERVING_ARENA);

    const address = fns.VirtualAlloc.handler([0, 100, MEM_COMMIT | MEM_RESERVE, 0x04]);

    assert.notEqual(address, 0);
    // Not merely page-aligned: an allocator built on VirtualAlloc may recover
    // the base of a reservation from the top bits of an address inside it,
    // which only works because Windows never begins one anywhere else.
    assert.equal(address % GRANULARITY, 0);
    assert.ok(all(host.bytes.subarray(address, address + PAGE_SIZE), 0),
        'a committed page reads as zero on Windows, and code depends on it');
    assert.equal(host.written(), 0,
        'and on Windows that costs nothing at the call: the page is a promise, not a memset');
    assert.equal(fns.VirtualAlloc.handler([0, 0, MEM_COMMIT, 0x04]), 0, 'zero bytes is a failure');
});

test('a reservation over memory something else had is cleared before it is handed back', ()=>{
    const { host, fns } = setup(RESERVING_ARENA);

    const first = fns.VirtualAlloc.handler([0, GRANULARITY, MEM_RESERVE, 0x04]);
    host.dirty(first, GRANULARITY);
    assert.equal(fns.VirtualFree.handler([first, 0, MEM_RELEASE]), 1);

    const again = fns.VirtualAlloc.handler([0, GRANULARITY, MEM_RESERVE, 0x04]);
    assert.equal(again, first);
    assert.ok(all(host.bytes.subarray(again, again + GRANULARITY), 0),
        'a program that reserves memory must not be able to read the last tenant\'s');
});

test('committing a page a second time keeps what the program put in it', ()=>{
    // Documented: MEM_COMMIT on already-committed pages succeeds and does not
    // zero them. An allocator built on VirtualAlloc commits up to its own
    // high-water mark every time it grows, so it does this constantly -- and
    // zeroing there would erase the objects it is growing around.
    const { host, fns } = setup(RESERVING_ARENA);
    const reserved = fns.VirtualAlloc.handler([0, GRANULARITY, MEM_RESERVE, 0x04]);

    assert.equal(fns.VirtualAlloc.handler([reserved, PAGE_SIZE, MEM_COMMIT, 0x04]), reserved);
    host.dirty(reserved, PAGE_SIZE);
    const before = host.written();

    assert.equal(fns.VirtualAlloc.handler([reserved, PAGE_SIZE * 2, MEM_COMMIT, 0x04]), reserved);
    assert.ok(all(host.bytes.subarray(reserved, reserved + PAGE_SIZE), 0xaa),
        'the page that was already committed keeps its contents');
    assert.ok(all(host.bytes.subarray(reserved + PAGE_SIZE, reserved + PAGE_SIZE * 2), 0),
        'and the page that was not reads as zero');
    assert.equal(host.written(), before, 'neither costs a write');
});

test('a page given back reads as zeroes when the program commits it again', ()=>{
    const { host, fns } = setup(RESERVING_ARENA);
    const reserved = fns.VirtualAlloc.handler([0, GRANULARITY, MEM_RESERVE, 0x04]);
    fns.VirtualAlloc.handler([reserved, PAGE_SIZE * 2, MEM_COMMIT, 0x04]);
    host.dirty(reserved, PAGE_SIZE * 2);

    // Windows takes the pages away and gives new ones back on the next commit.
    assert.equal(fns.VirtualFree.handler([reserved, PAGE_SIZE, MEM_DECOMMIT]), 1);
    const before = host.written();
    assert.equal(fns.VirtualAlloc.handler([reserved, PAGE_SIZE, MEM_COMMIT, 0x04]), reserved);

    assert.ok(all(host.bytes.subarray(reserved, reserved + PAGE_SIZE), 0));
    assert.equal(host.written() - before, PAGE_SIZE, 'exactly the page that was given back');
    assert.ok(all(host.bytes.subarray(reserved + PAGE_SIZE, reserved + PAGE_SIZE * 2), 0xaa),
        'the page that was kept is untouched');
});

test('VirtualFree releases whole reservations only', ()=>{
    const { fns } = setup(RESERVING_ARENA);
    const address = fns.VirtualAlloc.handler([0, PAGE_SIZE, MEM_COMMIT | MEM_RESERVE, 0x04]);
    const heap = fns.GetProcessHeap.handler();
    const block = fns.HeapAlloc.handler([heap, 0, 32]);

    assert.equal(fns.VirtualFree.handler([address, PAGE_SIZE, MEM_RELEASE]), 0,
        'MEM_RELEASE with a size is the documented way to get FALSE');
    assert.equal(fns.VirtualFree.handler([block, 0, MEM_RELEASE]), 0,
        'a heap block is not a reservation');
    assert.equal(fns.VirtualFree.handler([address, PAGE_SIZE, MEM_DECOMMIT]), 1);
    assert.equal(fns.VirtualFree.handler([address, 0, MEM_RELEASE]), 1);
    assert.equal(fns.VirtualFree.handler([address, 0, MEM_RELEASE]), 0, 'released once, no more');
});

test('a release of part of an allocation splits it, what is left keeping its pages', ()=>{
    // Wine's ntdll virtual.c test_NtFreeVirtualMemory: the pages released
    // go, each side is an allocation of its own, committed, protected and
    // holding what it held.
    const { fns, host } = recording();
    const base = fns.VirtualAlloc.handler([0, 0x10000, MEM_COMMIT | MEM_RESERVE, 0x04]);
    assert.equal(fns.VirtualProtect.handler([base + 0x3000, PAGE_SIZE, 0x02, base]), 1);
    host.bytes[base + 0x2000] = 0x5a;
    const part = /** @type {any} */ (fns)[RELEASE_PART];
    assert.equal(part(base + 0x1000, PAGE_SIZE), 1);
    /** @param {number} address */
    const query = address=>{
        assert.equal(fns.VirtualQuery.handler([address, 0x100, MBI.SIZE]), MBI.SIZE);
        const view = new DataView(host.bytes.buffer);
        return [MBI.AllocationBase, MBI.RegionSize, MBI.State, MBI.Protect]
            .map(field=>view.getUint32(0x100 + field, true));
    };
    assert.deepEqual(query(base), [base, PAGE_SIZE, 0x1000, 0x04], 'its own allocation');
    assert.equal(query(base + 0x1000)[2], 0x10000, 'the released page is free');
    assert.deepEqual(query(base + 0x2000), [base + 0x2000, PAGE_SIZE, 0x1000, 0x04]);
    assert.deepEqual(query(base + 0x3000), [base + 0x2000, PAGE_SIZE, 0x1000, 0x02],
        'its protection kept');
    assert.equal(host.bytes[base + 0x2000], 0x5a, 'and what it held');
    assert.equal(fns.VirtualFree.handler([base, 0, MEM_RELEASE]), 1, 'the first part, whole');
    assert.equal(fns.VirtualFree.handler([base + 0x2000, 0, MEM_RELEASE]), 1, 'the rest');
    assert.equal(part(base, 0x20000), 0, 'nothing allocated there any more');
});

test('a release of part of an allocation gives back no frame of what is left', ()=>{
    /** @type {number[][]} */
    const given = [];
    const allocator = createHeapAllocator({ ...RESERVING_ARENA, back: ()=>true,
        unback: (from, to)=>given.push([from, to]) });
    const fns = createHeapFunctions({ ...fakeHost(RESERVING_ARENA), allocator });
    const base = fns.VirtualAlloc.handler([0, 0x40000, MEM_COMMIT | MEM_RESERVE, 0x04]);
    const part = /** @type {any} */ (fns)[RELEASE_PART];
    assert.equal(part(base + 0x1000, PAGE_SIZE), 1);
    assert.deepEqual(given, [], 'the frame holds pages of the program\'s still');
    assert.equal(part(base + 0x20000, 0x10000), 1);
    assert.deepEqual(given, [[base + 0x20000, base + 0x30000]], 'the one released whole');
});

test('VirtualAlloc at a chosen address only succeeds where we already have it', ()=>{
    const { fns } = setup();
    const address = fns.VirtualAlloc.handler([0, PAGE_SIZE * 2, MEM_RESERVE, 0x04]);

    assert.equal(fns.VirtualAlloc.handler([address, PAGE_SIZE, MEM_COMMIT, 0x04]), address,
        'committing inside an existing reservation is the common two-step pattern');
    assert.equal(fns.VirtualAlloc.handler([address, PAGE_SIZE * 4, MEM_COMMIT, 0x04]), 0,
        'a request larger than the reservation cannot be satisfied there');
    assert.equal(fns.VirtualAlloc.handler([0x900000, PAGE_SIZE, MEM_COMMIT, 0x04]), 0,
        'an address we never handed out is not ours to map');
});

/**
 * The VirtualAlloc setup, with the last errors it set kept in order.
 *
 * @param {{ base: number, size: number }} [arena]
 */
function recording(arena = RESERVING_ARENA){
    /** @type {number[]} */
    const errors = [];
    const host = { ...fakeHost(arena), setLastError: (/** @type {number} */ code)=>{
        errors.push(code);
    } };
    return { host, errors, fns: createHeapFunctions(host) };
}

test('a commit the machine has no memory for is refused, and leaves nothing behind', ()=>{
    const { host, errors } = recording();
    // Room up to the arena's second granule and no further.
    const limit = RESERVING_ARENA.base + GRANULARITY;
    const fns = createHeapFunctions({ ...host, back: (/** @type {number} */ _from, /** @type {number} */ end)=>end <= limit });
    const COMMITMENT_LIMIT = 1455;

    // Reserving costs nothing; a commit inside the reservation past the room is refused.
    const reserved = fns.VirtualAlloc.handler([0, 3 * GRANULARITY, MEM_RESERVE, 0x04]);
    assert.equal(reserved, RESERVING_ARENA.base);
    assert.equal(fns.VirtualAlloc.handler([reserved, GRANULARITY, MEM_COMMIT, 0x04]), reserved);
    assert.equal(fns.VirtualAlloc.handler([reserved + GRANULARITY, PAGE_SIZE, MEM_COMMIT, 0x04]),
        0);
    assert.equal(errors.at(-1), COMMITMENT_LIMIT);
    assert.equal(fns.VirtualFree.handler([reserved, 0, MEM_RELEASE]), 1);

    // Reserved and committed at once, with no address and with one: refused
    // whole, the span free for a reservation after.
    assert.equal(fns.VirtualAlloc.handler([0, 2 * GRANULARITY, MEM_RESERVE | MEM_COMMIT, 0x04]),
        0);
    assert.equal(errors.at(-1), COMMITMENT_LIMIT);
    assert.equal(fns.VirtualAlloc.handler([RESERVING_ARENA.base, 2 * GRANULARITY,
        MEM_RESERVE | MEM_COMMIT, 0x04]), 0);
    assert.equal(errors.at(-1), COMMITMENT_LIMIT);
    assert.equal(fns.VirtualAlloc.handler([RESERVING_ARENA.base, 4 * GRANULARITY, MEM_RESERVE,
        0x04]), RESERVING_ARENA.base, 'nothing of the refused commits holds the arena');
});

test('a heap block the machine has no memory for says so, not that the arena was full', ()=>{
    // .NET's ngen ran out at 5 GB of machine with 770 MB of its arena free,
    // and the report named only the free arena: the cause was not in it.
    const limit = RESERVING_ARENA.base + GRANULARITY;
    /** @type {string[]} */
    const said = [];
    const fns = createHeapFunctions({ ...fakeHost(), arena: RESERVING_ARENA,
        allocator: createHeapAllocator({ ...RESERVING_ARENA,
            back: (/** @type {number} */ _from, /** @type {number} */ end)=>end <= limit }),
        divergence: (/** @type {string} */ api, /** @type {string} */ detail)=>{
            said.push(`${api}: ${detail}`);
        } });
    const heap = fns.GetProcessHeap.handler();
    assert.equal(fns.HeapAlloc.handler([heap, 0, 2 * GRANULARITY]), 0);
    assert.equal(said.length, 1);
    assert.match(said[0], /^HeapAlloc: \d+ bytes refused: the machine's memory has no room/);
});

// A frame of the RAM backs a 64 KiB frame of the space while anything is handed out
// there (`roadmap/mmu.md`, B2): a block freed gives back the frames it leaves wholly free.
test('a freed block gives back the frames it leaves wholly free, and no other', ()=>{
    /** @type {[number, number][]} */
    const given = [];
    const allocator = createHeapAllocator({ base: GRANULARITY, size: 16 * GRANULARITY,
        unback: (from, to)=>given.push([from, to]) });
    const first = allocator.allocate(GRANULARITY + GRANULARITY / 2);
    const second = allocator.allocate(GRANULARITY / 2);
    assert.deepEqual([first, second], [GRANULARITY, 2 * GRANULARITY + GRANULARITY / 2]);
    allocator.free(first);
    assert.deepEqual(given, [[GRANULARITY, 2 * GRANULARITY]], 'the frame shared with the'
        + ' second block kept');
    allocator.free(second);
    assert.deepEqual(given.at(-1), [2 * GRANULARITY, 3 * GRANULARITY]);
});

/**
 * An allocator over a machine that maps a frame only where none is backed, counting what it
 * maps and gives back by caller, as the space's frames line does.
 * @param {Record<string, any>} [options]
 */
function framesMachine(options = {}){
    /** @type {Set<number>} */
    const frames = new Set();
    /** @type {Record<string, [number, number]>} */
    const by = {};
    /** @type {string[]} */
    const order = [];
    let refuse = 0;
    const allocator = createHeapAllocator({ base: GRANULARITY, size: 256 * GRANULARITY,
        back: (from, to, caller = '')=>{
            if (refuse > 0)
            {
                refuse--;
                return false;
            }
            for (let at = from - from % GRANULARITY; at < to; at += GRANULARITY)
            {
                if (!frames.has(at))
                {
                    frames.add(at);
                    (by[caller] ??= [0, 0])[0]++;
                    order.push(`map ${caller}`);
                }
            }
            return true;
        },
        unback: (from, to, caller = '')=>{
            for (let at = from; at < to; at += GRANULARITY)
            {
                if (frames.delete(at))
                {
                    (by[caller] ??= [0, 0])[1]++;
                    order.push(`unmap ${caller}`);
                }
            }
        }, ...options });
    return { allocator, frames, by, order, refuseNext: ()=>{
        refuse = 1;
    } };
}

test('a commit zeroes nothing in frames its own call was given, and all it hands over that was'
    + ' there before: random programs over frames that do not always go back', ()=>{
    const COUNT = 40;
    const arena = { base: GRANULARITY, size: COUNT * GRANULARITY };
    let zeroed = 0;
    let given = 0;
    for (let seed = 1; seed <= 30; seed++)
    {
        let state = seed * 7919;
        const roll = (/** @type {number} */ most)=>{
            state = (Math.imul(state, 1103515245) + 12345) >>> 0;
            return (state >>> 8) % most;
        };
        const host = fakeHost(arena);
        /** @type {Set<number>} */
        const frames = new Set();
        /** The frames the call under way was given. @type {Set<number>} */
        const fresh = new Set();
        host.onWrite((address, length)=>{
            for (let page = address; page < address + length; page += 4096)
            {
                assert.ok(!fresh.has(Math.floor(page / GRANULARITY)), `seed ${seed}: written`);
            }
        });
        /** @param {number} from @param {number} to @param {string} [_caller]
         * @param {number[]} [spans] */
        const back = (from, to, _caller, spans)=>{
            for (let at = from - from % GRANULARITY; at < to; at += GRANULARITY)
            {
                if (!frames.has(at))
                {
                    frames.add(at);
                    fresh.add(at / GRANULARITY);
                    host.bytes.fill(0, at, at + GRANULARITY);
                    spans?.push(at, at + GRANULARITY);
                }
            }
            return true;
        };
        const unback = (/** @type {number} */ from, /** @type {number} */ to)=>{
            for (let at = from; at < to; at += GRANULARITY)
            {
                // One another holds stays, with what the program left there.
                if (roll(4) > 0 && frames.delete(at))
                {
                    host.bytes.fill(0xee, at, at + GRANULARITY);
                }
            }
        };
        const allocator = createHeapAllocator({ ...arena,
            back: (from, to, caller = '')=>back(from, to, caller, []), unback });
        const fns = createHeapFunctions({ ...host, allocator, back, unback });
        /** @type {{ at: number, pages: number, held: Map<number, number> }[]} */
        const blocks = [];
        const alloc = (/** @type {number[]} */ ...args)=>{
            fresh.clear();
            const before = host.filled();
            const answer = Number(fns.VirtualAlloc.handler(args)) >>> 0;
            zeroed += host.filled() - before;
            given += fresh.size;
            return answer;
        };
        for (let turn = 0; turn < 120; turn++)
        {
            const block = blocks[roll(blocks.length || 1)];
            const kind = roll(5);
            if (block === undefined || kind === 0)
            {
                const pages = 1 + roll(80);
                const committing = roll(2) === 0;
                const at = alloc(0, pages * 4096, committing ? 0x3000 : 0x2000, 4);
                at !== 0 && blocks.push({ at, pages, held: new Map(committing
                    ? Array.from({ length: pages }, (_, k)=>[k, 0]) : []) });
            }
            else if (kind === 1)
            {
                fns.VirtualFree.handler([block.at, 0, 0x8000]);
                blocks.splice(blocks.indexOf(block), 1);
            }
            else
            {
                const from = roll(block.pages);
                const count = 1 + roll(block.pages - from);
                if (kind === 2)
                {
                    fns.VirtualFree.handler([block.at + from * 4096, count * 4096, 0x4000]);
                }
                else
                {
                    assert.notEqual(alloc(block.at + from * 4096, count * 4096, 0x1000, 4), 0);
                }
                for (let k = from; k < from + count; k++)
                {
                    kind === 2 ? block.held.delete(k) : block.held.has(k) || block.held.set(k, 0);
                }
            }
            for (const { at, held } of blocks)
            {
                for (const [k, value] of held)
                {
                    const page = host.bytes.subarray(at + k * 4096, at + (k + 1) * 4096);
                    assert.ok([0, 1111, 4095].every(byte=>page[byte] === value),
                        `seed ${seed}, turn ${turn}: page ${k} of 0x${at.toString(16)} is not`
                        + ` all ${value}`);
                    if (roll(3) === 0)
                    {
                        const next = 1 + roll(200);
                        page.fill(next);
                        held.set(k, next);
                    }
                }
            }
        }
    }
    assert.ok(zeroed > 0 && given > 500, `${zeroed} bytes zeroed, ${given} frames given`);
});

// A load frees and allocates the same sizes over and over: a heap's frames a freed block
// left whole stay backed for its next blocks, not unmapped to be mapped again at once.
test('a heap\'s block freed and allocated again keeps its frames backed', ()=>{
    /** @type {number[]} */
    const zeroed = [];
    const clean = (/** @type {number} */ at, /** @type {number} */ length)=>{
        zeroed.push(at, length);
        return true;
    };
    const { allocator, by, frames } = framesMachine({ clean });
    const heap = 0x10000;
    allocator.allocate(0x100, { owner: heap });
    for (let round = 0; round < 100; round++)
    {
        const block = allocator.allocate(3 * GRANULARITY, { owner: heap });
        const other = allocator.allocate(GRANULARITY + 0x100, { owner: heap });
        allocator.free(block);
        allocator.free(other);
    }
    assert.deepEqual(by, { heap: [5, 0] }, 'mapped once, never given back');
    assert.equal(allocator.diagnostics().keptFrames, 4);
    // Each kept frame a block takes reads zero, as a frame committed again does: a program
    // that found zeros in memory its heap had just committed finds them still.
    assert.ok(zeroed.length > 0 && zeroed.every((n, at)=>at % 2 === 0
        ? n % GRANULARITY === 0 : n === GRANULARITY), 'whole kept frames zeroed');
    // A kept frame a block takes is the block's: giving back what is kept leaves it.
    const block = allocator.allocate(3 * GRANULARITY, { owner: heap });
    allocator.giveBackKept();
    for (let at = block - block % GRANULARITY; at < block + 3 * GRANULARITY; at += GRANULARITY)
    {
        assert.ok(frames.has(at), `0x${at.toString(16)} still backed`);
    }
});

test('frames kept for a heap are given back past the bound, the oldest first, and for any'
    + ' other block placed on them', ()=>{
    const { allocator, frames, by, order } = framesMachine({ keep: 2 });
    const heap = 0x10000;
    allocator.allocate(0x100, { owner: heap });
    // Three frames left whole by the frees, the first of them the oldest.
    const blocks = [0, 1, 2].map(()=>allocator.allocate(GRANULARITY, { owner: heap }));
    blocks.forEach(block=>allocator.free(block));
    assert.equal(allocator.diagnostics().keptFrames, 2);
    assert.deepEqual(by.heap, [4, 1], 'past the bound of two');
    assert.deepEqual([2, 3, 4].map(frame=>frames.has(frame * GRANULARITY)), [false, true, true]);
    // A reservation or a view takes the frames as a fresh arena's: given back before it.
    order.length = 0;
    const view = allocator.allocate(4 * GRANULARITY, { owner: Symbol('file view'),
        alignment: GRANULARITY });
    assert.ok(view > 0);
    assert.deepEqual(order.slice(0, 2), ['unmap heap', 'unmap heap'], 'before it is backed');
    assert.equal(allocator.diagnostics().keptFrames, 0);
    // A heap's block of frames of its own reads zero: a kept frame it cannot zero (no
    // `clean` here) is mapped again; its own frames, freed, are kept as any heap's.
    allocator.free(view);
    const mid = allocator.allocate(GRANULARITY, { owner: heap });
    allocator.free(mid);
    assert.ok(allocator.diagnostics().keptFrames > 0);
    order.length = 0;
    const large = allocator.allocate(0x7f000, { owner: heap });
    assert.ok(order.includes('unmap heap') && order.at(-1) === 'map heap large',
        'the kept frame mapped again');
    allocator.free(large);
    assert.equal(allocator.diagnostics().keptFrames, 2, 'its frames kept to the bound');
    allocator.giveBackKept();
    assert.equal(allocator.diagnostics().keptFrames, 0);
    // A block placed at an address alike.
    const again = allocator.allocate(GRANULARITY, { owner: heap });
    allocator.free(again);
    const kept = allocator.diagnostics().keptFrames;
    assert.ok(kept > 0);
    order.length = 0;
    const at = 64 * GRANULARITY;
    assert.ok(allocator.allocateAt(GRANULARITY * 2, at - GRANULARITY * 2,
        { owner: Symbol('image') }));
    assert.deepEqual(order.slice(0, kept), new Array(kept).fill('unmap heap'));
});

test('a large block all of whose frames read zero says so, and no other does', ()=>{
    const FRAME = GRANULARITY;
    const COUNT = 256;
    let large = 0;
    let told = 0;
    for (let seed = 1; seed <= 20; seed++)
    {
        let state = seed * 7919 >>> 0;
        const next = (/** @type {number} */ below)=>{
            state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
            return Math.floor(state / 2 ** 32 * below);
        };
        // What each frame is: with no page, or the program's bytes in it, or zeros.
        const [NONE, WRITTEN, ZEROS] = [0, 1, 2];
        const frames = new Uint8Array(COUNT + 1).fill(NONE);
        const heap = createHeapAllocator({ base: FRAME, size: COUNT * FRAME, keep: 12,
            isRead: ()=>next(8) === 0,
            clean: (address, length)=>{
                frames.fill(ZEROS, address / FRAME, (address + length) / FRAME);
                return next(5) > 0;
            },
            back: (from, to, _caller, given)=>{
                for (let at = Math.floor(from / FRAME); at < Math.ceil(to / FRAME); at++)
                {
                    if (frames[at] === NONE)
                    {
                        frames[at] = ZEROS;
                        given?.push(at * FRAME, (at + 1) * FRAME);
                    }
                }
                return true;
            },
            // A frame somebody holds keeps its page, and what is in it.
            unback: (/** @type {number} */ from, /** @type {number} */ to)=>{
                next(6) > 0 && frames.fill(NONE, from / FRAME, to / FRAME);
            } });
        const live = [];
        for (let turn = 0; turn < 400; turn++)
        {
            if (live.length > 12 || live.length > 0 && next(3) === 0)
            {
                heap.free(live.splice(next(live.length), 1)[0]);
                continue;
            }
            const bytes = next(3) === 0 ? 1 + next(3 * FRAME) : 8 * FRAME + next(20 * FRAME);
            const at = heap.allocate(bytes, 1);
            if (at === 0)
            {
                continue;
            }
            const block = heap.block(at);
            const its = frames.subarray(Math.floor(at / FRAME), Math.ceil((at + bytes) / FRAME));
            const isZero = its.every(one=>one === ZEROS);
            if (bytes >= 8 * FRAME)
            {
                assert.ok(!block?.fresh || isZero, `seed ${seed}, turn ${turn}: ${bytes} at ${at}`);
                large++;
                told += block?.fresh ? 1 : 0;
            }
            its.fill(WRITTEN);
            live.push(at);
        }
    }
    assert.ok(told > large * 0.35 && told < large, `${told} of ${large} large blocks`);
});

test('the frames kept for a heap are given back where the memory has no room, and when asked',
    ()=>{
        const { allocator, by, refuseNext } = framesMachine();
        const heap = 0x10000;
        allocator.allocate(0x100, { owner: heap });
        allocator.free(allocator.allocate(2 * GRANULARITY, { owner: heap }));
        assert.equal(allocator.diagnostics().keptFrames, 2);
        refuseNext();
        assert.ok(allocator.allocate(GRANULARITY, { owner: Symbol('virtual'),
            alignment: GRANULARITY }) > 0, 'backed once the kept frames are given back');
        assert.equal(allocator.diagnostics().keptFrames, 0);
        allocator.free(allocator.allocate(2 * GRANULARITY, { owner: heap }));
        assert.ok(allocator.diagnostics().keptFrames > 0);
        allocator.giveBackKept();
        assert.equal(allocator.diagnostics().keptFrames, 0);
        assert.equal(by.heap[0] - by.heap[1], 1, 'only the first block\'s frame left');
    });

// A block past the virtual-memory threshold is a VirtualAlloc of its own on Windows: here it
// takes whole frames, so the space backs it as one run (`back` given the block alone).
test('a block of 0x7F000 bytes or more starts on a frame of its own and shares none', ()=>{
    /** @type {[number, number][]} */
    const backed = [];
    const allocator = createHeapAllocator({ base: GRANULARITY, size: 64 * GRANULARITY,
        back: (from, to)=>backed.push([from, to]) > 0 });
    const small = allocator.allocate(0x100);
    const large = allocator.allocate(0x7f000);
    const after = allocator.allocate(0x100);
    assert.equal(large % GRANULARITY, 0, 'on a frame');
    assert.ok(large >= small + GRANULARITY, 'not on the frame of the small block');
    assert.deepEqual(backed[1], [large, large + 0x80000], 'whole frames, backed at once');
    assert.ok(after < large || after >= large + 0x80000, 'and no block after it on its frames');
});

test('a decommit gives back the frames of a reservation that hold no page it still commits',
    ()=>{
        /** @type {[number, number][]} */
        const given = [];
        const fns = createHeapFunctions({ ...fakeHost(RESERVING_ARENA),
            unback: (/** @type {number} */ from, /** @type {number} */ to)=>{
                given.push([from, to]);
            } });
        const at = fns.VirtualAlloc.handler([0, 3 * GRANULARITY, MEM_RESERVE | MEM_COMMIT, 0x04]);
        assert.equal(at, RESERVING_ARENA.base);
        // A page of the middle frame decommitted leaves the rest of it committed.
        assert.equal(fns.VirtualFree.handler([at + GRANULARITY, PAGE_SIZE, MEM_DECOMMIT]), 1);
        assert.deepEqual(given, []);
        assert.equal(fns.VirtualFree.handler([at + GRANULARITY + PAGE_SIZE,
            GRANULARITY - PAGE_SIZE, MEM_DECOMMIT]), 1);
        assert.deepEqual(given, [[at + GRANULARITY, at + 2 * GRANULARITY]]);
    });

test('the allocator places a block at a chosen address only when all of it is free', ()=>{
    const allocator = createHeapAllocator({ base: 0x10000, size: 0x40000 });

    assert.equal(allocator.allocateAt(0x20000, 0x10000, { owner: 'mine' }), true);
    assert.equal(allocator.block(0x20000)?.owner, 'mine');
    assert.equal(allocator.allocateAt(0x28000, 0x1000), false, 'inside a block already there');
    assert.equal(allocator.allocateAt(0x1f000, 0x2000), false, 'running into one');
    assert.equal(allocator.allocateAt(0x48000, 0x10000), false, 'running out of the arena');
    assert.equal(allocator.allocateAt(0x8000, 0x1000), false, 'before the arena');

    // What is left on either side is still there to be handed out.
    assert.equal(allocator.allocateAt(0x10000, 0x10000), true);
    assert.equal(allocator.allocateAt(0x30000, 0x20000), true);
    assert.equal(allocator.allocate(8), 0, 'and that was all of it');
    assert.equal(allocator.free(0x20000), true);
    assert.equal(allocator.allocate(0x10000), 0x20000, 'a placed block frees like any other');
});

test('MEM_RESERVE at an address places the reservation there, on its granule', ()=>{
    const { fns, errors } = recording();
    const wanted = 2 * GRANULARITY + 0x1234;

    assert.equal(fns.VirtualAlloc.handler([wanted, PAGE_SIZE, MEM_RESERVE, 0x04]),
        2 * GRANULARITY, 'the address is rounded down to where a reservation may begin');
    assert.equal(fns.VirtualAlloc.handler([wanted + PAGE_SIZE, 0x100, MEM_COMMIT, 0x04]),
        2 * GRANULARITY + 2 * PAGE_SIZE, 'and its pages can be committed');
    assert.equal(fns.VirtualAlloc.handler([wanted + PAGE_SIZE, PAGE_SIZE, MEM_COMMIT, 0x04]), 0,
        'up to the page the last byte asked for, and not past it');

    assert.equal(fns.VirtualAlloc.handler([wanted, PAGE_SIZE, MEM_RESERVE, 0x04]), 0,
        'a reservation cannot be made over another');
    assert.equal(fns.VirtualAlloc.handler([2 * GRANULARITY, PAGE_SIZE, MEM_RESERVE | MEM_COMMIT,
        0x04]), 0, 'nor committed into being there');
    assert.deepEqual(errors, Array(3).fill(ERROR_INVALID_ADDRESS));

    assert.equal(fns.VirtualAlloc.handler([3 * GRANULARITY, 2 * PAGE_SIZE,
        MEM_RESERVE | MEM_COMMIT, 0x04]), 3 * GRANULARITY, 'where it is free, both at once');
});

test('VirtualAlloc refuses a type that asks for nothing, or MEM_RESET with more', ()=>{
    const { fns, errors } = recording();

    assert.equal(fns.VirtualAlloc.handler([0, PAGE_SIZE, 0, 0x04]), 0);
    assert.equal(fns.VirtualAlloc.handler([0, PAGE_SIZE, MEM_DECOMMIT, 0x04]), 0);
    assert.equal(fns.VirtualAlloc.handler([0, PAGE_SIZE, MEM_RESET | MEM_COMMIT, 0x04]), 0);
    assert.equal(fns.VirtualAlloc.handler([0, 0, MEM_COMMIT, 0x04]), 0);
    assert.deepEqual(errors, Array(4).fill(ERROR_INVALID_PARAMETER));

    assert.notEqual(fns.VirtualAlloc.handler([0, PAGE_SIZE, MEM_COMMIT | MEM_TOP_DOWN, 0x04]), 0,
        'a hint nothing here acts on is not a reason to refuse');
});

test('a reservation past the end of user address space is an invalid parameter, said nowhere', ()=>{
    // Windows refuses it the same way: no divergence to report.
    /** @type {number[]} */
    const errors = [];
    /** @type {string[]} */
    const said = [];
    const fns = createHeapFunctions({ ...fakeHost(RESERVING_ARENA),
        setLastError: (/** @type {number} */ code)=>errors.push(code),
        divergence: (/** @type {string} */ api, /** @type {string} */ detail)=>
            said.push(`${api}: ${detail}`) });
    assert.equal(fns.VirtualAlloc.handler([0xffee0000, GRANULARITY, MEM_RESERVE, 0x04]), 0);
    assert.equal(fns.VirtualAlloc.handler([0x7ffe0000, 2 * GRANULARITY, MEM_RESERVE, 0x04]), 0,
        'one that runs over the end too');
    assert.deepEqual(errors, [ERROR_INVALID_PARAMETER, ERROR_INVALID_PARAMETER]);
    assert.deepEqual(said, []);
});

test('MEM_RESET keeps the pages and what is in them, inside a reservation only', ()=>{
    const { host, fns, errors } = recording();
    const reserved = fns.VirtualAlloc.handler([0, GRANULARITY, MEM_RESERVE | MEM_COMMIT, 0x04]);
    host.dirty(reserved, PAGE_SIZE);
    const before = host.written();

    assert.equal(fns.VirtualAlloc.handler([reserved + 0x10, PAGE_SIZE, MEM_RESET, 0x04]),
        reserved);
    assert.equal(host.written(), before, 'nothing is written: the contents are only undefined');
    assert.equal(fns.VirtualAlloc.handler([0, PAGE_SIZE, MEM_RESET, 0x04]), 0);
    assert.deepEqual(errors, [ERROR_INVALID_ADDRESS]);
});

// A program's word about its memory reaches the memory's frames (Cellar's discard,
// offer, reclaim and pageIn), with the answer Windows gives for it.
test('MEM_RESET, DiscardVirtualMemory, Offer/ReclaimVirtualMemory and PrefetchVirtualMemory'
    + ' are said to the memory, with what Windows answers', ()=>{
    /** @type {[string, number, number][]} */
    const said = [];
    let lost = false;
    const { host } = recording();
    /** @param {string} kind @param {number} from @param {number} to */
    const hint = (kind, from, to)=>{
        said.push([kind, from, to]);
        return !(kind === 'reclaim' && lost);
    };
    const fns = createHeapFunctions({ ...host, hint });
    const at = fns.VirtualAlloc.handler([0, GRANULARITY, MEM_RESERVE | MEM_COMMIT, 0x04]);
    assert.equal(fns.VirtualAlloc.handler([at + 0x10, PAGE_SIZE, MEM_RESET, 0x04]), at);
    assert.equal(fns.DiscardVirtualMemory.handler([at, 2 * PAGE_SIZE]), 0);
    assert.equal(fns.OfferVirtualMemory.handler([at, PAGE_SIZE, 4]), 0);
    assert.equal(fns.ReclaimVirtualMemory.handler([at, PAGE_SIZE]), 0, 'kept');
    lost = true;
    assert.equal(fns.ReclaimVirtualMemory.handler([at, PAGE_SIZE]), 170, 'ERROR_BUSY: gone');
    const discard = ['discard', at, at + 2 * PAGE_SIZE];
    assert.deepEqual(said, [discard, discard,
        ['offer', at, at + PAGE_SIZE], ['reclaim', at, at + PAGE_SIZE],
        ['reclaim', at, at + PAGE_SIZE]], 'a reset rounds out to whole pages');
    said.length = 0;
    assert.equal(fns.OfferVirtualMemory.handler([at, PAGE_SIZE, 0]), 87, 'no such priority');
    assert.equal(fns.OfferVirtualMemory.handler([at + 1, PAGE_SIZE, 4]), 87, 'not a page');
    assert.equal(fns.ReclaimVirtualMemory.handler([at, 100]), 87, 'not whole pages');
    assert.equal(fns.DiscardVirtualMemory.handler([at + 2 * GRANULARITY, PAGE_SIZE]), 87,
        'nothing committed there');
    assert.deepEqual(said, [], 'nothing refused reached the memory');
    // One WIN32_MEMORY_RANGE_ENTRY: its address and its size.
    host.guest.set32(at + 0x100, at);
    host.guest.set32(at + 0x104, 3 * PAGE_SIZE);
    assert.equal(fns.PrefetchVirtualMemory.handler([0xffffffff, 1, at + 0x100, 0]), 1);
    assert.equal(fns.PrefetchVirtualMemory.handler([0x44, 1, at + 0x100, 0]), 1,
        'the ranges of another process are its own');
    assert.deepEqual(said, [['pageIn', at, at + 3 * PAGE_SIZE]]);
});

test('a 64-bit PrefetchVirtualMemory reads 16-byte entries whole, from an array past 4 GiB', ()=>{
    // Two entries, each half with a high dword, so a 4-byte field or an 8-byte stride reads wrong.
    /** @type {[string, number, number][]} */
    const said = [];
    const wide = fakeHost(RESERVING_ARENA, undefined, 8);
    // 4 GiB + x is the buffer's 0x1000 + x, so an address cut to its low half reads other bytes.
    const guest = { ...wide.guest, ptr: (/** @type {number} */ at)=>
        wide.guest.ptr(at >= 2 ** 32 ? at - 2 ** 32 + 0x1000 : at) };
    const fns = createHeapFunctions({ ...wide, guest, pointerSize: 8,
        hint: (/** @type {string} */ kind, /** @type {number} */ from, /** @type {number} */ to)=>{
            said.push([kind, from, to]);
            return true;
        } });
    const view = new DataView(wide.bytes.buffer);
    const array = 0x100;
    view.setBigUint64(array, 0x1_4000_0000n, true);
    view.setBigUint64(array + 8, 3n * BigInt(PAGE_SIZE), true);
    view.setBigUint64(array + 16, 0x2_0000_1000n, true);
    view.setBigUint64(array + 24, 0x1_0000_2000n, true);
    const entries = [['pageIn', 0x1_4000_0000, 0x1_4000_0000 + 3 * PAGE_SIZE],
        ['pageIn', 0x2_0000_1000, 0x2_0000_1000 + 0x1_0000_2000]];

    assert.equal(fns.PrefetchVirtualMemory.handler(Object.assign([0xffffffff, 2, array, 0],
        { high: [0xffffffff, 0, 0, 0] })), 1);
    assert.deepEqual(said, entries);
    said.length = 0;
    wide.bytes.copyWithin(0x1000 + array, array, array + 32);
    wide.bytes.fill(0, array, array + 32);
    assert.equal(fns.PrefetchVirtualMemory.handler(Object.assign([0xffffffff, 2, array, 0],
        { high: [0xffffffff, 0, 1, 0] })), 1);
    assert.deepEqual(said, entries, 'the array\'s address whole');
});

test('VirtualFree says why it failed', ()=>{
    const { fns, errors } = recording();
    const reserved = fns.VirtualAlloc.handler([0, GRANULARITY, MEM_RESERVE, 0x04]);

    assert.equal(fns.VirtualFree.handler([reserved, 0, MEM_RELEASE | MEM_DECOMMIT]), 0);
    assert.equal(fns.VirtualFree.handler([reserved, 0, 0]), 0);
    assert.equal(fns.VirtualFree.handler([reserved, PAGE_SIZE, MEM_RELEASE]), 0);
    assert.equal(fns.VirtualFree.handler([reserved + PAGE_SIZE, 0, MEM_RELEASE]), 0,
        'a release names the reservation by its base');
    assert.equal(fns.VirtualFree.handler([3 * GRANULARITY, 0, MEM_RELEASE]), 0);
    assert.equal(fns.VirtualFree.handler([reserved, GRANULARITY * 2, MEM_DECOMMIT]), 0,
        'a decommit past the reservation\'s end');
    assert.deepEqual(errors, [
        ERROR_INVALID_PARAMETER, ERROR_INVALID_PARAMETER, ERROR_INVALID_PARAMETER,
        ERROR_INVALID_ADDRESS, ERROR_INVALID_ADDRESS, ERROR_INVALID_ADDRESS,
    ]);
    assert.equal(fns.VirtualFree.handler([reserved, 0, MEM_RELEASE]), 1);
});

test('pages decommitted apart are given back apart: the one between keeps its contents', ()=>{
    const { host, fns } = recording();
    const reserved = fns.VirtualAlloc.handler([0, GRANULARITY, MEM_RESERVE | MEM_COMMIT, 0x04]);
    host.dirty(reserved, 3 * PAGE_SIZE);

    assert.equal(fns.VirtualFree.handler([reserved, PAGE_SIZE, MEM_DECOMMIT]), 1);
    assert.equal(fns.VirtualFree.handler([reserved + 2 * PAGE_SIZE + 8, 8, MEM_DECOMMIT]), 1,
        'a decommit may name any page inside the reservation');
    fns.VirtualAlloc.handler([reserved, 3 * PAGE_SIZE, MEM_COMMIT, 0x04]);

    assert.ok(all(host.bytes.subarray(reserved, reserved + PAGE_SIZE), 0));
    assert.ok(all(host.bytes.subarray(reserved + PAGE_SIZE, reserved + 2 * PAGE_SIZE), 0xaa),
        'the page that was never given back');
    assert.ok(all(host.bytes.subarray(reserved + 2 * PAGE_SIZE, reserved + 3 * PAGE_SIZE), 0));
});

test('a decommit with no size takes the whole reservation from its base and is refused inside it',
    ()=>{
        const { host, fns, errors } = recording();
        const reserved = fns.VirtualAlloc.handler([0, GRANULARITY, MEM_RESERVE | MEM_COMMIT, 0x04]);
        host.dirty(reserved, 4 * PAGE_SIZE);

        // Wine's NtFreeVirtualMemory: STATUS_FREE_VM_NOT_AT_BASE, and nothing taken.
        assert.equal(fns.VirtualFree.handler([reserved + PAGE_SIZE, 0, MEM_DECOMMIT]), 0);
        assert.deepEqual(errors, [ERROR_INVALID_ADDRESS]);
        fns.VirtualAlloc.handler([reserved, 4 * PAGE_SIZE, MEM_COMMIT, 0x04]);
        assert.ok(all(host.bytes.subarray(reserved, reserved + 4 * PAGE_SIZE), 0xaa),
            'every page keeps what it held');

        assert.equal(fns.VirtualFree.handler([reserved, 0, MEM_DECOMMIT]), 1);
        fns.VirtualAlloc.handler([reserved, 4 * PAGE_SIZE, MEM_COMMIT, 0x04]);
        assert.ok(all(host.bytes.subarray(reserved, reserved + 4 * PAGE_SIZE), 0),
            'from the base, all of it is given back');
    });

test('every function declares the stack it pops', ()=>{
    const { fns } = setup();
    // stdcall: the callee cleans up, so a wrong count corrupts the guest stack
    // silently. These are the documented signatures, in bytes.
    assert.equal(argBytesOf(fns.GetProcessHeap), 0);
    assert.equal(argBytesOf(fns.HeapCreate), 12);
    assert.equal(argBytesOf(fns.HeapDestroy), 4);
    assert.equal(argBytesOf(fns.HeapAlloc), 12);
    assert.equal(argBytesOf(fns.HeapReAlloc), 16);
    assert.equal(argBytesOf(fns.HeapFree), 12);
    assert.equal(argBytesOf(fns.HeapSize), 12);
    assert.equal(argBytesOf(fns.VirtualAlloc), 16);
    assert.equal(argBytesOf(fns.VirtualFree), 12);
});

test('a moveable allocation is an entry of the handle table, locked into its block', ()=>{
    // Windows' layout, which programs read through the handle and Wine's heap
    // test reads whole: two words, flags then the block, the handle the
    // second's address; in use 1, moveable 2, the lock count from bit 16.
    /** @type {number[]} */
    const errors = [];
    const host = { ...fakeHost(ARENA), setLastError: (/** @type {number} */ code)=>errors.push(code) };
    const fns = createHeapFunctions(host);
    const view = new DataView(host.bytes.buffer);
    const entry = (/** @type {number} */ handle)=>
        [view.getUint32(handle - 4, true), view.getUint32(handle, true)];

    const handle = fns.GlobalAlloc.handler([GMEM_MOVEABLE, 64]);
    assert.equal(handle % 8, 4, 'a pointer past an alignment of two, where no block starts');
    const [flags, block] = entry(handle);
    assert.equal(flags, 0x3);
    assert.equal(fns.HeapSize.handler([fns.GetProcessHeap.handler(), 0, block]), 64);
    assert.equal(fns.GlobalLock.handler([handle]), block, 'locking hands out the block');
    assert.equal(fns.GlobalLock.handler([handle]), block);
    assert.deepEqual(entry(handle), [0x20003, block]);
    assert.equal(fns.GlobalFlags.handler([handle]), 2, 'the lock count');
    assert.equal(fns.GlobalHandle.handler([block]), handle, 'the block knows its handle');
    assert.equal(fns.GlobalSize.handler([handle]), 64);
    assert.equal(fns.GlobalUnlock.handler([handle]), 1, 'still locked');
    assert.equal(fns.GlobalUnlock.handler([handle]), 0, 'the last unlock');
    assert.equal(errors.at(-1), 0, 'answered with ERROR_SUCCESS');
    assert.equal(fns.GlobalUnlock.handler([handle]), 0);
    assert.equal(errors.at(-1), 158, 'and once more, ERROR_NOT_LOCKED');

    assert.equal(fns.GlobalFree.handler([handle]), 0);
    assert.notEqual(entry(handle)[0], 0, 'a freed entry links to the next free one');
    assert.equal(entry(handle)[1], 0);
    assert.equal(fns.GlobalFree.handler([handle]), handle, 'freeing it twice fails');
    assert.equal(errors.at(-1), 6);
    assert.equal(fns.GlobalFlags.handler([handle]), 0x8000);
    assert.equal(fns.GlobalLock.handler([handle]), 0);
});

test('a moveable allocation of nothing is discarded, and one asked discardable says so', ()=>{
    /** @type {number[]} */
    const errors = [];
    const host = { ...fakeHost(ARENA), setLastError: (/** @type {number} */ code)=>errors.push(code) };
    const fns = createHeapFunctions(host);
    const view = new DataView(host.bytes.buffer);

    const empty = fns.GlobalAlloc.handler([GMEM_MOVEABLE | GMEM_DISCARDABLE, 0]);
    assert.equal(view.getUint32(empty - 4, true), 0xf, 'in use, moveable, discardable, discarded');
    assert.equal(fns.GlobalFlags.handler([empty]), 0x4000 | 0x100);
    assert.equal(fns.LocalFlags.handler([empty]), 0x4000 | 0x0f00,
        'LMEM_DISCARDABLE in its spelling');
    assert.equal(fns.GlobalLock.handler([empty]), 0);
    assert.equal(errors.at(-1), 157, 'ERROR_DISCARDED');
    assert.equal(fns.GlobalSize.handler([empty]), 0);
    assert.equal(fns.GlobalReAlloc.handler([empty, 16, GMEM_MOVEABLE]), empty,
        'given a block again');
    assert.equal(view.getUint32(empty - 4, true), 0x7);
    assert.equal(fns.GlobalSize.handler([empty]), 16);
    assert.equal(fns.GlobalReAlloc.handler([empty, 0, GMEM_MOVEABLE]), empty, 'and discarded');
    assert.equal(view.getUint32(empty, true), 0);

    const shared = fns.GlobalAlloc.handler([GMEM_MOVEABLE | GMEM_DISCARDABLE | GMEM_DDESHARE, 1]);
    assert.equal(view.getUint32(shared - 4, true), 0x8007);
    assert.equal(fns.GlobalFlags.handler([shared]), 0x2000 | 0x100);
});

test('a locked moveable block moves only when asked, and a fixed one turns moveable', ()=>{
    const { host, fns } = setup();
    const view = new DataView(host.bytes.buffer);
    const handle = fns.GlobalAlloc.handler([GMEM_MOVEABLE, 12]);
    const block = fns.GlobalLock.handler([handle]);
    host.writeMemory(block, new Uint8Array([1, 2, 3, 4]));
    assert.equal(fns.GlobalReAlloc.handler([handle, 4096, 0]), 0, 'locked, it may not move');
    assert.equal(fns.GlobalReAlloc.handler([handle, 0, GMEM_MOVEABLE]), 0, 'nor be discarded');
    assert.equal(fns.GlobalReAlloc.handler([handle, 4096, GMEM_MOVEABLE]), handle, 'unless asked');
    const moved = view.getUint32(handle, true);
    assert.deepEqual([...host.bytes.subarray(moved, moved + 4)], [1, 2, 3, 4]);
    assert.equal(fns.GlobalHandle.handler([moved]), handle, 'the handle went with the block');
    assert.equal(fns.GlobalReAlloc.handler([handle, 16, GMEM_MODIFY | GMEM_DISCARDABLE]), handle);
    assert.equal(view.getUint32(handle - 4, true) & 0xffff, 0x7, 'GMEM_MODIFY made it discardable');

    const fixed = fns.GlobalAlloc.handler([0, 16]);
    assert.equal(fns.GlobalReAlloc.handler([fixed, 0, GMEM_MODIFY]), fixed,
        'GMEM_MODIFY alone: as it was');
    const converted = fns.GlobalReAlloc.handler([fixed, 0, GMEM_MODIFY | GMEM_MOVEABLE]);
    assert.equal(converted % 8, 4, 'a handle now');
    assert.equal(fns.GlobalLock.handler([converted]), fixed, 'over the same block');
    assert.equal(fns.GlobalSize.handler([converted]), 16);
    const local = fns.LocalAlloc.handler([0, 16]);
    assert.equal(fns.LocalReAlloc.handler([local, 0, GMEM_MODIFY | GMEM_MOVEABLE]), local,
        'LocalReAlloc leaves a fixed block fixed');
    assert.equal(fns.LocalFlags.handler([local]), 0);
});

test('GlobalWire and GlobalFix lock a block, GlobalUnWire and GlobalUnfix unlock it', ()=>{
    // The 16-bit calls a heap library still looks up: each the lock or the
    // unlock it stood for.
    const { fns } = setup();
    const handle = fns.GlobalAlloc.handler([GMEM_MOVEABLE, 64]);
    const block = fns.GlobalWire.handler([handle]);
    assert.notEqual(block, 0);
    assert.equal(fns.GlobalFix.handler([handle]), 0);
    assert.equal(fns.GlobalFlags.handler([handle]), 2);
    assert.equal(fns.GlobalUnfix.handler([handle]), 0);
    assert.equal(fns.GlobalUnWire.handler([handle]), 0, 'the last unlock');
    assert.equal(fns.GlobalWire.handler([handle + 0x10000]), 0, 'no entry, no pointer');
    assert.deepEqual([fns.GlobalWire, fns.GlobalFix, fns.GlobalUnWire, fns.GlobalUnfix]
        .map(fn=>argBytesOf(fn)), [4, 4, 4, 4]);
});

test('a zero-initialised global allocation is actually zeroed', ()=>{
    const { host, fns } = setup();

    const handle = fns.GlobalAlloc.handler([GMEM_ZEROINIT, 32]);
    assert.equal(all(host.bytes.subarray(handle, handle + 32), 0), true);

    host.dirty(handle, 32);
    assert.equal(fns.GlobalFree.handler([handle]), 0);
    const kept = fns.GlobalAlloc.handler([0, 32]);
    assert.equal(kept, handle);
    assert.equal(all(host.bytes.subarray(kept, kept + 32), 0xaa), true,
        'and one that did not ask for it is left as it was found');
});

test('freeing answers with nothing on success and the handle back on failure', ()=>{
    // The opposite of almost everything else here, and a program tests it.
    const { fns } = setup();

    const handle = fns.GlobalAlloc.handler([0, 16]);
    assert.equal(fns.GlobalFree.handler([handle]), 0);
    assert.equal(fns.GlobalFree.handler([handle]), handle, 'freeing it twice fails');
    assert.equal(fns.GlobalLock.handler([handle]), 0, 'and it can no longer be locked');
});

test('LocalFree releases the same blocks GlobalAlloc hands out', ()=>{
    // Win32 keeps both spellings over one heap, and a program mixes them.
    const { fns } = setup();

    const handle = fns.GlobalAlloc.handler([0, 16]);
    assert.equal(fns.LocalFree.handler([handle]), 0);
    assert.equal(fns.LocalFree.handler([handle]), handle);
});

test('the local heap is the global heap, flags and handles alike', ()=>{
    const { host, fns } = setup();

    const handle = fns.LocalAlloc.handler([GMEM_ZEROINIT, 32]);
    assert.notEqual(handle, 0);
    assert.equal(all(host.bytes.subarray(handle, handle + 32), 0), true);
    assert.equal(fns.LocalLock.handler([handle]), handle);
    assert.equal(fns.LocalSize.handler([handle]), 32);
    assert.equal(fns.LocalHandle.handler([handle]), handle);
    assert.equal(fns.LocalUnlock.handler([handle]), 1);
    assert.equal(fns.GlobalFree.handler([handle]), 0, 'and the other spelling frees it');
    assert.equal(argBytesOf(fns.LocalAlloc), 8);
    assert.equal(argBytesOf(fns.LocalLock), 4);
});

test('a global block grows in place when it can and moves only when allowed to', ()=>{
    const { host, fns } = setup();

    const handle = fns.GlobalAlloc.handler([0, 16]);
    host.writeMemory(handle, new Uint8Array([1, 2, 3, 4]));
    // The neighbour stops the first block from growing where it is.
    const neighbour = fns.GlobalAlloc.handler([0, 16]);
    assert.notEqual(neighbour, 0);

    assert.equal(fns.GlobalReAlloc.handler([handle, 8, 0]), handle, 'shrinking stays put');
    assert.equal(fns.GlobalReAlloc.handler([handle, 4096, 0]), 0,
        'growing past the neighbour without GMEM_MOVEABLE fails');
    assert.equal(fns.GlobalSize.handler([handle]), 8, 'and leaves the block as it was');

    const moved = fns.LocalReAlloc.handler([handle, 4096, GMEM_MOVEABLE | GMEM_ZEROINIT]);
    assert.notEqual(moved, 0);
    assert.notEqual(moved, handle);
    assert.deepEqual([...host.bytes.subarray(moved, moved + 4)], [1, 2, 3, 4],
        'the data went with it');
    assert.equal(all(host.bytes.subarray(moved + 8, moved + 4096), 0), true, 'the tail is zeroed');
    assert.equal(fns.GlobalSize.handler([handle]), 0, 'the old block is gone');
    assert.equal(argBytesOf(fns.GlobalReAlloc), 12);
});

test('a live fixed block has no flags and a stranger is GMEM_INVALID_HANDLE', ()=>{
    const { fns } = setup();
    const handle = fns.GlobalAlloc.handler([0, 16]);
    assert.equal(fns.GlobalFlags.handler([handle]), 0);
    assert.equal(fns.GlobalFlags.handler([0x1234]), 0x8000);
    assert.equal(argBytesOf(fns.GlobalFlags), 4);
    assert.equal(argBytesOf(fns.LocalFlags), 4);
});

test('HeapSummary adds up the heap\'s live blocks, and wants its own size first', ()=>{
    // kernel32's heap tests: a structure whose cb is not its size is
    // ERROR_INVALID_PARAMETER; the allocated figure is the live blocks' sizes.
    /** @type {number[]} */
    const errors = [];
    const host = {
        ...fakeHost({ base: 0x1000, size: 0x10000 }),
        setLastError: (/** @type {number} */ code)=>errors.push(code),
    };
    const fns = createHeapFunctions(host);
    const heap = fns.HeapCreate.handler([0, 0, 0]);
    fns.HeapAlloc.handler([heap, 0, 0x100]);
    fns.HeapAlloc.handler([heap, 0, 0x200]);
    const freed = fns.HeapAlloc.handler([heap, 0, 0x300]);
    fns.HeapAlloc.handler([fns.GetProcessHeap.handler(), 0, 0x400]);
    fns.HeapFree.handler([heap, 0, freed]);
    const summary = 0x100;
    const dword = (/** @type {number} */ at)=>new DataView(host.bytes.buffer).getUint32(at, true);

    assert.equal(fns.HeapSummary.handler([heap, 0, summary]), 0);
    assert.deepEqual(errors, [ERROR_INVALID_PARAMETER]);

    host.bytes.set([20, 0, 0, 0], summary);
    assert.equal(fns.HeapSummary.handler([heap, 0, summary]), 1);
    assert.equal(dword(summary + 4), 0x300, 'the blocks still allocated in that heap');
    assert.ok(dword(summary + 8) >= dword(summary + 4), 'committed covers allocated');
    assert.ok(dword(summary + 12) >= dword(summary + 8), 'reserved covers committed');
    assert.equal(argBytesOf(fns.HeapSummary), 12);
});

test('the global functions declare the stack they pop', ()=>{
    const { fns } = setup();
    assert.equal(argBytesOf(fns.GlobalAlloc), 8);
    assert.equal(argBytesOf(fns.GlobalFree), 4);
    assert.equal(argBytesOf(fns.GlobalLock), 4);
    assert.equal(argBytesOf(fns.GlobalUnlock), 4);
    assert.equal(argBytesOf(fns.GlobalSize), 4);
    assert.equal(argBytesOf(fns.LocalFree), 4);
});

test('GlobalMemoryStatusEx reports the arena in 64-bit fields and insists on its own size', ()=>{
    const { host, fns } = setup();
    const view = new DataView(host.bytes.buffer);
    const at = 0x100;
    assert.equal(argBytesOf(fns.GlobalMemoryStatusEx), 4);

    view.setUint32(at, 32, true);
    assert.equal(fns.GlobalMemoryStatusEx.handler([at]), 0,
        'a MEMORYSTATUS-sized buffer is refused');
    assert.equal(fns.GlobalMemoryStatusEx.handler([0]), 0);

    view.setUint32(at, 64, true);
    assert.equal(fns.GlobalMemoryStatusEx.handler([at]), 1);
    assert.equal(view.getUint32(at, true), 64);
    assert.equal(view.getBigUint64(at + 8, true), BigInt(ARENA.size), 'total physical');
    const free = view.getBigUint64(at + 16, true);
    assert.ok(free > 0n && free <= BigInt(ARENA.size), 'available physical is what the arena has');
    assert.equal(view.getBigUint64(at + 24, true), 3n * BigInt(ARENA.size),
        'the commit limit: memory and a page file twice as large, where the run says none');
    assert.equal(view.getBigUint64(at + 32, true), free + 2n * BigInt(ARENA.size),
        'available: what of the memory is free, and the page file');
    assert.equal(view.getBigUint64(at + 40, true), BigInt(ARENA.size), 'total virtual');
    assert.equal(view.getBigUint64(at + 56, true), 0n, 'no extended virtual');
});

test('GetProcessMemoryInfo reports what the arena handed out, in the form cb asks for', ()=>{
    /** @type {number[]} */
    const errors = [];
    const host = { ...fakeHost(), setLastError: (/** @type {number} */ e)=>errors.push(e) };
    const fns = createHeapFunctions(host);
    const view = new DataView(host.bytes.buffer);
    const at = 0x100;
    assert.equal(argBytesOf(fns.K32GetProcessMemoryInfo), 12);

    assert.equal(fns.K32GetProcessMemoryInfo.handler([-1, at, 36]), 0, 'too small');
    assert.deepEqual(errors, [24], 'ERROR_BAD_LENGTH');

    const heap = fns.GetProcessHeap.handler();
    assert.notEqual(fns.HeapAlloc.handler([heap, 0, 0x1000]), 0);
    view.setUint32(at + 40, 0xdeadbeef, true);
    assert.equal(fns.K32GetProcessMemoryInfo.handler([-1, at, 40]), 1);
    assert.equal(view.getUint32(at, true), 40);
    const working = view.getUint32(at + 12, true);
    assert.ok(working >= 0x1000 && working <= ARENA.size, 'the working set covers the allocation');
    assert.ok(view.getUint32(at + 8, true) >= working, 'the peak covers the current figure');
    assert.equal(view.getUint32(at + 32, true), working, 'page file use is the same bytes');
    assert.equal(view.getUint32(at + 40, true), 0xdeadbeef, 'the plain form stops at 40 bytes');

    assert.equal(fns.K32GetProcessMemoryInfo.handler([-1, at, 44]), 1);
    assert.equal(view.getUint32(at, true), 44);
    assert.equal(view.getUint32(at + 40, true), view.getUint32(at + 12, true), 'private bytes');
});

test('GetPerformanceInfo reports the arena in pages and takes only its own size', ()=>{
    /** @type {number[]} */
    const errors = [];
    const host = { ...fakeHost(), setLastError: (/** @type {number} */ e)=>errors.push(e) };
    const fns = createHeapFunctions(host);
    const view = new DataView(host.bytes.buffer);
    const at = 0x100;
    assert.equal(argBytesOf(fns.K32GetPerformanceInfo), 8);
    assert.equal(fns.K32GetPerformanceInfo.handler([at, 55]), 0, 'one byte short');
    assert.equal(fns.K32GetPerformanceInfo.handler([at, 57]), 0, 'one byte over');
    assert.deepEqual(errors, [24, 24], 'ERROR_BAD_LENGTH both ways');

    const heap = fns.GetProcessHeap.handler();
    assert.notEqual(fns.HeapAlloc.handler([heap, 0, 0x2000]), 0);
    assert.equal(fns.K32GetPerformanceInfo.handler([at, 56]), 1);
    const field = (/** @type {number} */ offset)=>view.getUint32(at + offset, true);
    assert.equal(field(0), 56);
    assert.equal(field(40), 4096, 'PageSize');
    assert.equal(field(16), Math.floor(ARENA.size / 4096), 'PhysicalTotal in pages');
    assert.ok(field(4) >= 2 && field(4) <= field(8), 'the commit charge covers the allocation');
    assert.equal(field(4) + field(20), field(16), 'committed and available make the whole');
    assert.ok(field(12) >= field(4), 'the peak covers the current charge');
    assert.equal(field(48), 1, 'the one running process');
    assert.equal(field(52), 1);
});

test('a refused allocation says what was asked and what was left', ()=>{
    // A program told it has run out of memory says so in its own words and
    // exits; the report is the only account of how much it asked for.
    const host = fakeHost();
    /** @type {[string, string][]} */
    const reports = [];
    const fns = createHeapFunctions({
        ...host,
        /** @param {string} api @param {string} detail */
        divergence: (api, detail)=>{
            reports.push([api, detail]);
        },
    });
    const heap = fns.GetProcessHeap.handler();
    assert.notEqual(fns.HeapAlloc.handler([heap, 0, 64]), 0);
    assert.equal(fns.HeapAlloc.handler([heap, 0, ARENA.size * 2]), 0);
    assert.equal(fns.VirtualAlloc.handler([0, ARENA.size * 2, 0x1000, 4]), 0);
    assert.equal(reports.length, 2);
    assert.equal(reports[0][0], 'HeapAlloc');
    assert.match(reports[0][1],
        /^\d+ bytes refused: the arena has \d+ largest free of \d+ free, \d+ used in 1 blocks \(heap 0x[0-9a-f]+ \d+ in 1\)$/,
        'with who holds what');
    assert.equal(reports[1][0], 'VirtualAlloc');
    assert.equal(fns[PROCESS_ALLOCATE](ARENA.size * 2), 0);
    assert.equal(reports[2][0], 'processHeapAllocate');
});

test('a reservation is a whole granule, and a commit inside it is whole pages', ()=>{
    // Windows reserves in 64K granules whatever size was asked, so a program
    // that reserves a size and commits up to the granule's end is within its
    // rights; and a commit names a byte, not a page, and covers the pages the
    // bytes lie in.
    const host = fakeHost({ base: 0x100000, size: 0x200000 });
    /** @type {string[]} */
    const reports = [];
    const fns = createHeapFunctions({
        ...host,
        /** @param {string} api @param {string} detail */
        divergence: (api, detail)=>{
            reports.push(`${api}: ${detail}`);
        },
    });
    const reserved = fns.VirtualAlloc.handler([0, 0x11000, MEM_RESERVE, 4]);
    assert.notEqual(reserved, 0);
    assert.equal(reserved % 0x10000, 0, 'granule aligned');
    // The last page of the granule, past the size that was asked for.
    assert.equal(fns.VirtualAlloc.handler([reserved + 0x1f000, 0x1000, MEM_COMMIT, 4]),
        reserved + 0x1f000, 'the last page of the granule is the program to commit');
    // An unaligned address and a size that reach into the next page.
    assert.equal(fns.VirtualAlloc.handler([reserved + 0x1010, 0x1000, MEM_COMMIT, 4]),
        reserved + 0x1000, 'answered with the page the address is in');
    assert.deepEqual(reports, [], 'nothing was refused');
    // Past the granule is another matter, and says so.
    assert.equal(fns.VirtualAlloc.handler([reserved + 0x20000, 0x1000, MEM_COMMIT, 4]), 0);
    assert.equal(reports.length, 1);
    assert.match(reports[0], /^VirtualAlloc: commit of 4096 bytes at 0x[0-9a-f]+ refused/);
});

test('FlushInstructionCache succeeds, because a program that has written code checks it', ()=>{
    const { fns } = setup();
    // A runtime writes a thunk, flushes, and jumps into it. Failure here is a
    // reason not to jump, and the processor already notices a written code page.
    assert.equal(fns.FlushInstructionCache.handler([0xffffffff, 0x401000, 16]), 1);
    assert.equal(argBytesOf(fns.FlushInstructionCache), 12);
});

test('the pages of COM\'s method tables are writable data to VirtualQuery and VirtualProtect, the'
    + ' heap\'s too, till VirtualProtect gives its pages another (ddraw1 test_vtbl_protection)',
()=>{
    const host = fakeHost(RESERVING_ARENA);
    const allocator = createHeapAllocator(host.arena);
    const fns = createHeapFunctions({ ...host, allocator });
    const tables = allocator.allocate(0x2000, { owner: TABLES });
    const other = allocator.allocate(0x100);
    const buffer = allocator.allocate(0x40);
    const view = new DataView(host.bytes.buffer);
    /** @param {number} at */
    const protection = at=>{
        assert.equal(fns.VirtualQuery.handler([at, buffer, MBI.SIZE]), MBI.SIZE);
        return view.getUint32(buffer + MBI.Protect, true);
    };
    assert.equal(protection(tables + 0x10), 0x04, 'PAGE_READWRITE');
    assert.equal(protection(other), 0x04, 'a heap\'s block');
    assert.equal(fns.VirtualProtect.handler([other, 0x10, 0x40, buffer]), 1);
    assert.equal(view.getUint32(buffer, true), 0x04, 'the heap\'s old protection');
    assert.equal(protection(other), 0x40, 'PAGE_EXECUTE_READWRITE, for code a program makes there');
    assert.equal(fns.VirtualProtect.handler([other, 0x10, 0x04, buffer]), 1);
    assert.equal(view.getUint32(buffer, true), 0x40);
    const code = allocator.allocate(0x2000, { owner: CODE, alignment: 0x1000 });
    assert.equal(protection(code), 0x40, 'the engine\'s own code');
    // Reserved by the program, what the heap's pages were given is no more.
    const block = allocator.allocate(GRANULARITY, { alignment: GRANULARITY });
    assert.equal(fns.VirtualProtect.handler([block, 0x1000, 0x40, buffer]), 1);
    allocator.free(block);
    assert.equal(fns.VirtualAlloc.handler([block, 0x1000, MEM_RESERVE | MEM_COMMIT, 2]), block);
    assert.equal(protection(block), 2);
    assert.equal(fns.VirtualFree.handler([block, 0, MEM_RELEASE]), 1);
    assert.equal(allocator.allocate(GRANULARITY, { alignment: GRANULARITY }), block);
    assert.equal(protection(block), 4);
    assert.equal(fns.VirtualProtect.handler([tables, 0x10, 0x40, buffer]), 1);
    assert.equal(view.getUint32(buffer, true), 0x04, 'the old protection, as it was told');
});

test('VirtualQuery on a gap outside the arena answers the whole run up to the next region', ()=>{
    // A crash reporter or heap manager walking the address space with
    // `addr += RegionSize` must see the whole gap, not one page of it. It is
    // reserved rather than free: nothing can be reserved there.
    const host = regionHost([
        { base: 0x10000, size: 0x1000 },
        { base: 0x20000, size: 0x1000 },
    ]);
    const fns = createHeapFunctions(host);
    const buffer = host.arena.base;

    assert.equal(fns.VirtualQuery.handler([0x11234, buffer, MBI.SIZE]), MBI.SIZE);

    const view = new DataView(host.bytes.buffer);
    assert.equal(view.getUint32(buffer + MBI.BaseAddress, true), 0x11000,
        'BaseAddress rounded down to the page the query address is in');
    assert.equal(view.getUint32(buffer + MBI.AllocationBase, true), 0x11000);
    assert.equal(view.getUint32(buffer + MBI.AllocationProtect, true), PAGE_NOACCESS);
    assert.equal(view.getUint32(buffer + MBI.RegionSize, true), 0x20000 - 0x11000,
        'the gap coalesced into one region, up to the next mapped base');
    assert.equal(view.getUint32(buffer + MBI.State, true), MEM_RESERVE);
    assert.equal(view.getUint32(buffer + MBI.Protect, true), 0);
    assert.equal(view.getUint32(buffer + MBI.Type, true), MEM_PRIVATE);
});

test('a walk of the space by RegionSize goes on past a region of a few bytes', ()=>{
    // A crash handler's: a Unity game that faulted asked after the page at 0x7000 for ever.
    const host = regionHost([{ base: 0x7000, size: 8 }, { base: 0x10000, size: 0x1234 },
        { base: 0x20000, size: 0x1000 }]);
    const fns = createHeapFunctions(host);
    const buffer = host.arena.base;
    const view = new DataView(host.bytes.buffer);
    const sizeAt = (/** @type {number} */ address)=>{
        assert.equal(fns.VirtualQuery.handler([address, buffer, MBI.SIZE]), MBI.SIZE);
        assert.equal(view.getUint32(buffer + MBI.BaseAddress, true), address & ~0xfff);
        return view.getUint32(buffer + MBI.RegionSize, true);
    };
    const met = [];
    for (let at = 0x5000; at < 0x21000; at += sizeAt(at))
    {
        met.push(at);
        assert.ok(met.length < 20, `standing at 0x${at.toString(16)}`);
    }
    assert.deepEqual(met, [0x5000, 0x7000, 0x8000, 0x10000, 0x12000, 0x20000]);
    // Past its bytes, the page is the region's all the same.
    assert.equal(sizeAt(0x7010), 0x1000);
    assert.equal(view.getUint32(buffer + MBI.State, true), 0x1000, 'committed');
});

test('VirtualQuery on a mapped image answers MEM_IMAGE from the image base', ()=>{
    // The CRT's __except_handler3 validates a frame's scope table this way: a
    // table not in MEM_IMAGE is not trusted, the frame's filter is never run,
    // and an exception the program itself catches (SetThreadName's
    // 0x406D1388) goes unhandled.
    const host = regionHost([{ base: 0x400000, size: 0x300000, kind: 'image' }]);
    const fns = createHeapFunctions(host);
    const buffer = host.arena.base;

    assert.equal(fns.VirtualQuery.handler([0x6d4878, buffer, MBI.SIZE]), MBI.SIZE);

    const view = new DataView(host.bytes.buffer);
    assert.equal(view.getUint32(buffer + MBI.BaseAddress, true), 0x6d4000);
    assert.equal(view.getUint32(buffer + MBI.AllocationBase, true), 0x400000,
        'the image base, where its headers are');
    assert.equal(view.getUint32(buffer + MBI.RegionSize, true), 0x700000 - 0x6d4000);
    assert.equal(view.getUint32(buffer + MBI.State, true), MEM_COMMIT);
    assert.equal(view.getUint32(buffer + MBI.Type, true), 0x1000000);
});

test('an image\'s page is not made writable where there is no commit for the program\'s copy of it:'
    + ' ERROR_COMMITMENT_LIMIT, its protection as it was', ()=>{
    const base = 0x400000;
    let commit = false;
    /** @type {number[]} */
    const errors = [];
    const host = { ...regionHost([{ base, size: 0x3000, kind: 'image' }]), own: ()=>commit,
        setLastError: (/** @type {number} */ code)=>errors.push(code) };
    host.bytes.set(imageHeaders(0x3000, [[0x1000, 0x1000, 0x60000020]]).subarray(0, 0x1000), base);
    const fns = createHeapFunctions(host);
    const buffer = host.arena.base;
    const view = new DataView(host.bytes.buffer);
    const protect = (/** @type {number} */ given)=>{
        view.setUint32(buffer, 0xdead, true);
        return [fns.VirtualProtect.handler([base + 0x1000, 0x1000, given, buffer]),
            view.getUint32(buffer, true)];
    };
    assert.deepEqual(protect(0x40), [0, 0xdead], 'refused before anything is written');
    assert.deepEqual(errors, [1455]);
    assert.deepEqual(protect(0x02), [1, 0x20], 'read-only takes no commit; it was as it had been');
    commit = true;
    assert.deepEqual(protect(0x40), [1, 0x02]);
});

test('a loaded image answers each section\'s protection, and keeps what VirtualProtect gives it',
    ()=>{
        // Wine's kernel32:loader: headers read-only, code PAGE_EXECUTE_READ,
        // data copy-on-write, a page no section covers closed; the whole
        // allocated PAGE_EXECUTE_WRITECOPY as MEM_IMAGE; a writable protection
        // given is its copy-on-write form (test_section_access's table:
        // PAGE_EXECUTE_READWRITE reads back PAGE_EXECUTE_WRITECOPY).
        const base = 0x400000;
        const headers = imageHeaders(0x5000, [[0x1000, 0x1000, 0x60000020],
            [0x3000, 0x1800, 0xc0000040]]);
        /** @type {number[][]} */
        const owned = [];
        const host = { ...regionHost([{ base, size: 0x5000, kind: 'image' }]),
            own: (/** @type {number} */ from, /** @type {number} */ to)=>void owned.push([from, to]) };
        host.bytes.set(headers.subarray(0, 0x1000), base);
        const fns = createHeapFunctions(host);
        const buffer = host.arena.base;
        const view = new DataView(host.bytes.buffer);
        /** @param {number} address */
        const query = address=>{
            assert.equal(fns.VirtualQuery.handler([address, buffer, MBI.SIZE]), MBI.SIZE);
            return [MBI.BaseAddress, MBI.AllocationBase, MBI.AllocationProtect, MBI.RegionSize,
                MBI.Protect, MBI.Type].map(field=>view.getUint32(buffer + field, true));
        };
        assert.deepEqual(query(base + 0x10), [base, base, 0x80, 0x1000, 0x02, 0x1000000]);
        assert.deepEqual(query(base + 0x1234), [base + 0x1000, base, 0x80, 0x1000, 0x20,
            0x1000000]);
        assert.deepEqual(query(base + 0x2000).slice(3, 5), [0x1000, 0x01]);
        assert.deepEqual(query(base + 0x3000).slice(3, 5), [0x2000, 0x08]);

        assert.equal(fns.VirtualProtect.handler([base + 0x1000, 0x10, 0x40, buffer + 0x40]), 1);
        assert.equal(view.getUint32(buffer + 0x40, true), 0x20, 'the section\'s, handed back');
        assert.deepEqual(query(base + 0x1000).slice(3, 5), [0x1000, 0x80]);
        assert.equal(fns.VirtualProtect.handler([base + 0x1000, 0x10, 0x20, buffer + 0x40]), 1);
        assert.equal(view.getUint32(buffer + 0x40, true), 0x80, 'what it was given, a copy');
        assert.deepEqual(owned, [[base + 0x1000, base + 0x2000]],
            'made writable, the page becomes a private copy; made read-only, nothing');
        assert.equal(fns.VirtualProtect.handler([base + 0x1000, 0x10, 0x04, buffer + 0x40]), 1);
        assert.deepEqual(query(base + 0x1000).slice(3, 5), [0x1000, 0x08]);
        assert.equal(fns.VirtualProtect.handler([base + 0x4000, 0x2000, 0x04, buffer + 0x40]),
            0, 'past the image\'s end');
    });

test('a commit over a loaded image is refused with ERROR_ACCESS_DENIED', ()=>{
    // Wine's kernel32:loader test_Loader: an image's pages are its own, as a
    // view's are; a commit over them is no reservation's.
    const { host, errors } = recording();
    const allocator = createHeapAllocator(host.arena);
    const own = createHeapFunctions({ ...host, allocator });
    const base = allocator.allocate(0x2000, { alignment: 0x10000, owner: 'image' });
    host.writeMemory(base, imageHeaders(0x2000, [[0x1000, 0x1000, 0x60000020]]));
    assert.equal(own.VirtualAlloc.handler([base, 0x1000, MEM_COMMIT, 0x02]), 0);
    assert.equal(errors.at(-1), 5);
});

test('an image loaded again where one was answers its own sections, not the protections given'
    + ' the one before', ()=>{
    // Wine's kernel32:loader writes one DLL over and over, a section's
    // characteristics changed each time and nothing else: each load is at
    // the same base with the same stamp, and is a new image.
    const host = fakeHost({ base: 0x10000, size: 0x40000 });
    const allocator = createHeapAllocator(host.arena);
    const fns = createHeapFunctions({ ...host, allocator });
    // The answers' buffer is a block of its own: the images take the arena's.
    const buffer = allocator.allocate(0x100);
    const view = new DataView(host.bytes.buffer);
    /** @param {number} characteristics */
    const load = characteristics=>{
        const base = allocator.allocate(0x3000, { alignment: 0x10000, owner: 'image' });
        host.writeMemory(base, imageHeaders(0x3000, [[0x1000, 0x1000, characteristics]]));
        return base;
    };
    /** @param {number} address */
    const protection = address=>{
        assert.equal(fns.VirtualQuery.handler([address, buffer, MBI.SIZE]), MBI.SIZE);
        return view.getUint32(buffer + MBI.Protect, true);
    };
    const first = load(0x60000020);
    assert.equal(fns.VirtualProtect.handler([first + 0x1000, 0x10, 0x02, buffer + 0x40]), 1);
    assert.equal(protection(first + 0x1000), 0x02, 'what VirtualProtect gave it');
    allocator.free(first);
    const second = load(0x20000020);
    assert.equal(second, first, 'the same base');
    assert.equal(protection(second + 0x1000), 0x10, 'its own section, PAGE_EXECUTE');
});

for (const pointerSize of /** @type {const} */ ([4, 8]))
{
    test('a loaded image\'s copy-on-write page written after its mapping is the process\'s own,'
        + ` read-write, in a ${8 * pointerSize}-bit process`, ()=>{
    // Wine's kernel32:loader (test_section_access): a write to a writable
    // section of a loaded DLL turns its page from PAGE_WRITECOPY to
    // PAGE_READWRITE, that page only; the loader's own writes before the
    // image is mapped are its making.
    /** @type {Set<number>} */
        const marks = new Set();
        /** @type {number[][]} */
        const watched = [];
        const host = {
            ...fakeHost({ base: 0x10000, size: 0x40000 }, undefined, pointerSize), pointerSize,
            /** @param {number} from @param {number} length */
            watchWrites: (from, length)=>{
                watched.push([from, length]);
                marks.clear();
                return { take: (/** @type {number} */ address, /** @type {number} */ bytes)=>{
                    const pages = [...marks].filter(page=>page >= address >>> 12
                    && page < Math.ceil((address + bytes) / PAGE_SIZE));
                    pages.forEach(page=>marks.delete(page));
                    return pages;
                } };
            },
        };
        const allocator = createHeapAllocator(host.arena);
        const fns = createHeapFunctions({ ...host, allocator });
        const buffer = allocator.allocate(0x100);
        const view = new DataView(host.bytes.buffer);
        const { RegionSize, Protect, SIZE } = memoryBasicInformation(pointerSize);
        /** @param {number} address */
        const query = address=>{
            assert.equal(fns.VirtualQuery.handler([address, buffer, SIZE]), SIZE);
            return [RegionSize, Protect].map(field=>view.getUint32(buffer + field, true));
        };
        const base = allocator.allocate(0x5000, { alignment: 0x10000, owner: 'image' });
        host.writeMemory(base, imageHeaders(0x5000, [[0x1000, 0x1000, 0x60000020],
            [0x2000, 0x3000, 0xc0000040]]));
        marks.add((base + 0x2000) >>> 12);
        /** @type {any} */ (fns)[IMAGE_MAPPED](base);
        assert.deepEqual(watched, [[base, 0x5000]], 'watched from its mapping');
        assert.deepEqual(query(base + 0x2000), [0x3000, 0x08], 'the loader\'s writes are no copy');

        marks.add((base + 0x3000) >>> 12);
        assert.deepEqual(query(base + 0x2000), [0x1000, 0x08]);
        assert.deepEqual(query(base + 0x3000), [0x1000, 0x04], 'written: its own copy');
        assert.deepEqual(query(base + 0x4000), [0x1000, 0x08]);
        assert.equal(fns.VirtualProtect.handler([base + 0x3000, 1, 0x08, buffer + 0x40]), 1);
        assert.equal(view.getUint32(buffer + 0x40, true), 0x04, 'the old protection, the copy\'s');
        assert.deepEqual(query(base + 0x3000), [0x1000, 0x04], 'a copy stays read-write');
        assert.deepEqual(query(base + 0x1000), [0x1000, 0x20], 'code is no copy');

        // An image with nothing copy-on-write is not watched.
        const plain = allocator.allocate(0x2000, { alignment: 0x10000, owner: 'image' });
        host.writeMemory(plain, imageHeaders(0x2000, [[0x1000, 0x1000, 0x60000020]]));
        /** @type {any} */ (fns)[IMAGE_MAPPED](plain);
        assert.equal(watched.length, 1);
    });
}

for (const pointerSize of /** @type {const} */ ([4, 8]))
{
    test('a mapped image\'s pages keep their protection when its headers are written over,'
        + ` in a ${8 * pointerSize}-bit process`, ()=>{
        // PECompact unpacks, then puts back headers whose code section is not
        // writable; 3DMark06's setup reads a file into that section.
        const host = { ...fakeHost({ base: 0x10000, size: 0x40000 }, undefined, pointerSize),
            pointerSize };
        const allocator = createHeapAllocator(host.arena);
        const fns = createHeapFunctions({ ...host, allocator });
        const buffer = allocator.allocate(0x100);
        const view = new DataView(host.bytes.buffer);
        const { Protect, SIZE } = memoryBasicInformation(pointerSize);
        /** @param {number} address */
        const protection = address=>{
            assert.equal(fns.VirtualQuery.handler([address, buffer, SIZE]), SIZE);
            return view.getUint32(buffer + Protect, true);
        };
        const mapped = /** @type {any} */ (fns)[IMAGE_MAPPED];
        const base = allocator.allocate(0x3000, { alignment: 0x10000, owner: 'image' });
        host.writeMemory(base, imageHeaders(0x3000, [[0x1000, 0x2000, 0xe0000020]]));
        mapped(base);
        assert.equal(fns.VirtualProtect.handler([base + 0x2000, 1, 0x02, buffer + 0x40]), 1);

        const packed = imageHeaders(0x3000, [[0x1000, 0x2000, 0x60000020]]);
        // Its TimeDateStamp too, by which an unannounced image is told from another.
        packed[new DataView(packed.buffer).getUint32(0x3c, true) + 8] ^= 1;
        for (const [what, headers] of /** @type {[string, Uint8Array][]} */ ([
            ['other headers', packed], ['none', new Uint8Array(0x400)]]))
        {
            host.writeMemory(base, headers);
            assert.equal(protection(base + 0x1000), 0x80, `its section's as mapped: ${what}`);
            assert.equal(protection(base + 0x2000), 0x02, `VirtualProtect's: ${what}`);
        }

        host.writeMemory(base, packed);
        mapped(base);
        assert.equal(protection(base + 0x1000), 0x20, 'a new mapping has its own');
        assert.equal(protection(base + 0x2000), 0x20, 'and nothing of the earlier one');
    });
}

test('a 64-bit VirtualQuery past 4 GiB answers whole addresses, its walk reaching the image there',
    ()=>{
        // A packer walks the space with `address += RegionSize` up to an image at
        // 0x140000000: an answer with the high half dropped sent it back below 4 GiB.
        const regions = [{ base: 0x10000, size: 0x1000 },
            { base: 0x40000000, size: 0x20000, kind: 'reserved' },
            { base: 0x140000000, size: 0x20000, kind: 'image' }];
        const host = { ...regionHost(regions, 8), pointerSize: 8,
            mappedTop: ()=>0x140020000 };
        const fns = createHeapFunctions(host);
        const buffer = host.arena.base;
        const view = new DataView(host.bytes.buffer);
        assert.ok(host.bytes.length < 0x20000, 'the high image does not back the gap');
        const quad = (/** @type {number} */ at)=>Number(view.getBigUint64(buffer + at, true));
        /** @param {number} address */
        const query = address=>fns.VirtualQuery.handler(Object.assign(
            [address >>> 0, buffer, 48], { high: [Math.floor(address / 2 ** 32), 0, 0] }));

        assert.equal(fns.VirtualQueryEx.handler([-1, 0x140001234, buffer, 48]), 48);
        assert.equal(quad(0), 0x140001000, 'a whole argument stays whole through the Ex call');
        assert.equal(query(0x140001234), 48);
        assert.equal(quad(0), 0x140001000, 'BaseAddress whole');
        assert.equal(quad(8), 0x140000000, 'AllocationBase, the image\'s');
        assert.equal(quad(24), 0x1f000, 'RegionSize to the image\'s end');
        assert.equal(view.getUint32(buffer + 32, true), MEM_COMMIT);
        assert.equal(view.getUint32(buffer + 40, true), 0x1000000, 'MEM_IMAGE');

        assert.equal(query(0x80000000), 48);
        assert.equal(quad(24), 0x140000000 - 0x80000000, 'the gap up to the image, in one');

        assert.equal(query(0x40001000), 48);
        assert.equal(view.getUint32(buffer + 32, true), MEM_RESERVE,
            'a region kept from everything is reserved, not the image');

        assert.equal(query(0x140030000), 0, 'past the highest region the space ends');
    });

test('HeapWalk names the heap as a region and then each busy block by address', ()=>{
    /** @type {number[]} */
    const errors = [];
    const host = { ...fakeHost({ base: 0x10000, size: 0x40000 }),
        setLastError: (/** @type {number} */ code)=>errors.push(code) };
    const fns = createHeapFunctions(host);
    const view = new DataView(host.bytes.buffer);
    const heap = fns.HeapCreate.handler([0, 0, 0]);
    const second = fns.HeapAlloc.handler([heap, 0, 300]);
    const first = fns.HeapAlloc.handler([heap, 0, 5]);
    const process = fns.GetProcessHeap.handler();
    const moveable = fns.GlobalAlloc.handler([GMEM_MOVEABLE, 24]);
    const entry = fns.HeapAlloc.handler([process, HEAP_ZERO_MEMORY, 28]);
    /** One step: the entry's fields, or null with the walk's end. */
    const step = (/** @type {number} */ of)=>(fns.HeapWalk.handler([of, entry]) === 0 ? null : {
        lpData: view.getUint32(entry, true), cbData: view.getUint32(entry + 4, true),
        overhead: view.getUint8(entry + 8), flags: view.getUint16(entry + 10, true),
        union: [0, 1, 2, 3].map(i=>view.getUint32(entry + 12 + i * 4, true)),
    });

    const region = step(heap);
    assert.equal(region?.flags, 1, 'PROCESS_HEAP_REGION first');
    assert.equal(region?.lpData, heap);
    assert.equal(region?.union[2], Math.min(first, second), 'its first block');
    const blocks = [step(heap), step(heap)];
    assert.deepEqual(blocks.map(each=>each?.lpData), [first, second].sort((x, y)=>x - y),
        'by address');
    assert.deepEqual(blocks.map(each=>each?.flags), [4, 4], 'PROCESS_HEAP_ENTRY_BUSY');
    assert.equal(blocks.find(each=>each?.lpData === first)?.cbData, 5, 'the size asked');
    assert.equal(blocks.find(each=>each?.lpData === first)?.overhead, 8 + 3,
        'the header and the rounding');
    assert.equal(step(heap), null);
    assert.equal(errors.at(-1), 259, 'ERROR_NO_MORE_ITEMS');

    // A moveable block says so and names its handle.
    view.setUint32(entry, 0, true);
    const found = [];
    for (let each = step(process); each; each = step(process))
    {
        found.push(each);
    }
    const block = view.getUint32(moveable, true);
    const ours = found.find(each=>each.lpData === block);
    assert.equal(ours?.flags, 0x14, 'busy and moveable');
    assert.equal(ours?.union[0], moveable, 'Block.hMem');

    view.setUint32(entry, 0x12345, true);
    assert.equal(fns.HeapWalk.handler([heap, entry]), 0);
    assert.equal(errors.at(-1), 87, 'an entry that is none of the heap\'s');
    assert.equal(fns.HeapWalk.handler([0x777, entry]), 0);
    assert.equal(errors.at(-1), 6, 'ERROR_INVALID_HANDLE');
});

test('GlobalLock hands back fixed memory that can be read, a heap block or not', ()=>{
    // LoadResource's HGLOBAL is a pointer into the image, and programs lock it
    // as the 16-bit API had them do; Wine's resource test does the same.
    /** @type {number[]} */
    const errors = [];
    const host = { ...fakeHost(),
        setLastError: (/** @type {number} */ code)=>errors.push(code),
        viewAt: (/** @type {number} */ at)=>(at >= 0x7f0000 && at < 0x7f2000
            ? { base: 0x7f0000, length: 0x2000, writable: false, sections: [
                { start: 0, end: 0x1000, protect: 0x02 },
                { start: 0x1000, end: 0x2000, protect: 0x01 }] } : null) };
    const fns = createHeapFunctions(host);
    assert.equal(fns.GlobalLock.handler([0x7f0010]), 0x7f0010, 'a readable resource');
    assert.equal(fns.LocalLock.handler([0x7f0010]), 0x7f0010, 'in either spelling');
    assert.deepEqual(errors, []);
    assert.equal(fns.GlobalLock.handler([0x7f1010]), 0, 'a page closed to reading');
    assert.equal(fns.GlobalLock.handler([0x900000]), 0, 'nothing mapped');
    assert.equal(fns.GlobalLock.handler([0]), 0);
    assert.deepEqual(errors, [6, 6, 6], 'ERROR_INVALID_HANDLE');
});

test('VirtualQuery on a view of a section answers MEM_MAPPED, as long as the view', ()=>{
    // A program opening a section another made learns its size this way.
    const host = { ...fakeHost(),
        viewAt: (/** @type {number} */ at)=>(at >= 0x7f0000 && at < 0x7f3000
            ? { base: 0x7f0000, length: 0x2100, writable: true } : null) };
    const fns = createHeapFunctions(host);
    const buffer = host.arena.base;
    assert.equal(fns.VirtualQuery.handler([0x7f1234, buffer, MBI.SIZE]), MBI.SIZE);
    const view = new DataView(host.bytes.buffer);
    assert.equal(view.getUint32(buffer + MBI.BaseAddress, true), 0x7f1000);
    assert.equal(view.getUint32(buffer + MBI.AllocationBase, true), 0x7f0000);
    assert.equal(view.getUint32(buffer + MBI.RegionSize, true), 0x2000,
        'to the view\'s last page, rounded up');
    assert.equal(view.getUint32(buffer + MBI.Protect, true), 0x04, 'PAGE_READWRITE');
    assert.equal(view.getUint32(buffer + MBI.Type, true), 0x40000, 'MEM_MAPPED');
});

test('VirtualQuery on an image\'s view answers MEM_IMAGE, each section with its protection', ()=>{
    // The CLR maps an assembly with SEC_IMAGE and asks after its pages so.
    const host = { ...fakeHost(),
        viewAt: (/** @type {number} */ at)=>(at >= 0x7f0000 && at < 0x7f4000
            ? { base: 0x7f0000, length: 0x4000, writable: false,
                sections: [{ start: 0x1000, end: 0x3000, protect: 0x20 },
                    { start: 0x3000, end: 0x4000, protect: 0x08 }] } : null) };
    const fns = createHeapFunctions(host);
    const buffer = host.arena.base;
    const view = new DataView(host.bytes.buffer);
    /** @param {number} at */
    const ask = at=>{
        fns.VirtualQuery.handler([at, buffer, MBI.SIZE]);
        return ['BaseAddress', 'AllocationBase', 'AllocationProtect', 'RegionSize', 'Protect',
            'Type'].map(field=>view.getUint32(buffer + /** @type {any} */ (MBI)[field], true));
    };
    assert.deepEqual(ask(0x7f0010), [0x7f0000, 0x7f0000, 0x80, 0x1000, 0x02, 0x1000000],
        'the headers, read-only');
    assert.deepEqual(ask(0x7f2010), [0x7f2000, 0x7f0000, 0x80, 0x1000, 0x20, 0x1000000],
        'the code, to its end');
    assert.deepEqual(ask(0x7f3000), [0x7f3000, 0x7f0000, 0x80, 0x1000, 0x08, 0x1000000],
        'the data, written as a copy');
});

test('VirtualQuery above the last region answers up to the top of user address space', ()=>{
    const host = regionHost([{ base: 0x10000, size: 0x1000 }]);
    const fns = createHeapFunctions(host);
    const buffer = host.arena.base;

    assert.equal(fns.VirtualQuery.handler([0x50000, buffer, MBI.SIZE]), MBI.SIZE);

    const view = new DataView(host.bytes.buffer);
    assert.equal(view.getUint32(buffer + MBI.BaseAddress, true), 0x50000);
    assert.equal(view.getUint32(buffer + MBI.RegionSize, true), USER_ADDRESS_SPACE_TOP - 0x50000);
    assert.equal(view.getUint32(buffer + MBI.State, true), MEM_RESERVE);
});

test('a free-space walker crosses three regions and stops at the top, never with a RegionSize of 0',
    ()=>{
        // The §13.8 regression: `for (a = 0; a < top; a += mbi.RegionSize)`
        // must step over each gap once, not 4 KiB at a time across it -- and,
        // at the real top of user address space, must be refused outright
        // rather than answered a free region it can never step across.
        const regions = [
            { base: 0x2000, size: 0x1000 },
            { base: 0x8000, size: 0x2000 },
            { base: 0x20000, size: 0x1000 },
        ];
        const host = regionHost(regions);
        const fns = createHeapFunctions(host);
        const buffer = host.arena.base;
        const view = new DataView(host.bytes.buffer);

        let address = 0;
        let calls = 0;
        let ret;
        for (;;)
        {
            ret = fns.VirtualQuery.handler([address, buffer, MBI.SIZE]);
            calls++;
            assert.ok(calls <= 2 * regions.length + 2,
                `not one page at a time (${calls} calls)`);
            if (ret === 0)
                break;
            const regionSize = view.getUint32(buffer + MBI.RegionSize, true);
            assert.ok(regionSize > 0, 'every answer advances the walk, never stalls at 0');
            address += regionSize;
        }

        assert.equal(ret, 0,
            'the walker is refused at the top of address space, never left spinning there');
    });

/**
 * The heap functions over an arena the memory layer maps as one region, as the
 * machine maps it, with somewhere below it for the answers to be written.
 */
function arenaQuery(){
    const host = {
        ...fakeHost(RESERVING_ARENA),
        /** @param {number} address */
        regionAt: address=>address >= RESERVING_ARENA.base
            && address < RESERVING_ARENA.base + RESERVING_ARENA.size ? RESERVING_ARENA : null,
        /** @param {number} address */
        nextRegionAfter: address=>address < RESERVING_ARENA.base ? RESERVING_ARENA : null,
    };
    const fns = createHeapFunctions(host);
    const buffer = 0x100;
    const view = new DataView(host.bytes.buffer);
    /** @param {number} address */
    const query = address=>{
        assert.equal(fns.VirtualQuery.handler([address, buffer, MBI.SIZE]), MBI.SIZE);
        return {
            base: view.getUint32(buffer + MBI.BaseAddress, true),
            allocationBase: view.getUint32(buffer + MBI.AllocationBase, true),
            size: view.getUint32(buffer + MBI.RegionSize, true),
            state: view.getUint32(buffer + MBI.State, true),
            protect: view.getUint32(buffer + MBI.Protect, true),
        };
    };
    return { fns, query, memory: { view } };
}

test('a guard page is closed to the processor until its first touch takes the guard away', ()=>{
    // Wine's kernel32:virtual (test_guard_page): PAGE_GUARD reads back until
    // the page is touched, a touch takes it away for good, VirtualLock over
    // it fails once with STATUS_GUARD_PAGE_VIOLATION, and a stack commits
    // its next guard page below the one it touched.
    /** @type {[number, number, boolean][]} */
    const access = [];
    /** @type {number[]} */
    const errors = [];
    const host = {
        ...fakeHost(RESERVING_ARENA),
        setLastError: (/** @type {number} */ code)=>errors.push(code),
        /** @param {number} address @param {number} length @param {boolean} open */
        pageAccess: (address, length, open)=>{
            if (length > 0)
            {
                access.push([address, length, open]);
            }
            return true;
        },
    };
    const fns = createHeapFunctions(host);
    const guard = /** @type {any} */ (fns)[GUARD_PAGES];
    const base = fns.VirtualAlloc.handler([0, 0x4000, MEM_RESERVE, 4]);
    assert.equal(fns.VirtualAlloc.handler([base + 0x3000, 0x1000, MEM_COMMIT, 0x104]),
        base + 0x3000);
    assert.deepEqual(access.at(-1), [base + 0x3000, 0x1000, false], 'closed, guarded');
    assert.equal(guard.touch(base + 0x2000), false, 'a reserved page has no guard');
    assert.equal(guard.touch(base + 0x3abc), true);
    assert.deepEqual(access.at(-1), [base + 0x3000, 0x1000, true], 'opened by the touch');
    assert.equal(guard.touch(base + 0x3abc), false, 'once');
    const old = 0x100;
    assert.equal(fns.VirtualProtect.handler([base + 0x3000, 0x1000, 4, old]), 1);
    assert.equal(new DataView(host.bytes.buffer).getUint32(old, true), 4, 'the guard gone');

    assert.equal(guard.commitGuard(base + 0x2000), true, 'the stack\'s next guard page');
    assert.deepEqual(access.at(-1), [base + 0x2000, 0x1000, false]);
    assert.equal(fns.VirtualLock.handler([base + 0x2000, 0x2000]), 0);
    assert.equal(errors.at(-1), 0x80000001, 'STATUS_GUARD_PAGE_VIOLATION');
    assert.equal(fns.VirtualLock.handler([base + 0x2000, 0x2000]), 1, 'the guard is gone');
    assert.equal(guard.touch(base + 0x2000), false);
});

test('a view\'s pages take a protection within what the view was mapped for', ()=>{
    // Wine's kernel32:virtual (test_mapping): VirtualQuery answers a view
    // with the protection it was mapped with until VirtualProtect gives a
    // page another, which must be within the view's access (else
    // ERROR_INVALID_PARAMETER), a run split where it changes; a commit over
    // a file's view is ERROR_ACCESS_DENIED, over a page-file section's view
    // it gives a protection within the view's (else ERROR_INVALID_PARAMETER);
    // PAGE_NOACCESS closes a page to the processor.
    /** @type {number[]} */
    const errors = [];
    /** @type {[number, number, boolean][]} */
    const access = [];
    /** @type {any} */
    let view = { base: 0x80000, length: 0x2000, writable: false, protect: 0x02,
        pages: new Map() };
    const host = {
        ...fakeHost({ base: 0x10000, size: 0x40000 }),
        setLastError: (/** @type {number} */ code)=>errors.push(code),
        viewAt: (/** @type {number} */ at)=>(at >= 0x80000 && at < 0x82000 ? view : null),
        /** @param {number} address @param {number} length @param {boolean} open */
        pageAccess: (address, length, open)=>{
            access.push([address, length, open]);
            return true;
        },
    };
    const fns = createHeapFunctions(host);
    const data = new DataView(host.bytes.buffer);
    /** @param {number} at */
    const query = at=>{
        assert.equal(fns.VirtualQuery.handler([at, 0x100, MBI.SIZE]), MBI.SIZE);
        return [MBI.AllocationProtect, MBI.RegionSize, MBI.State, MBI.Protect, MBI.Type]
            .map(field=>data.getUint32(0x100 + field, true));
    };
    assert.deepEqual(query(0x80000), [0x02, 0x2000, MEM_COMMIT, 0x02, 0x40000]);
    assert.equal(fns.VirtualProtect.handler([0x81000, 1, 0x04, 0x200]), 0, 'not writable');
    assert.equal(errors.at(-1), ERROR_INVALID_PARAMETER);
    assert.equal(fns.VirtualProtect.handler([0x81000, 1, 0x08, 0x200]), 1, 'its own copy');
    assert.equal(data.getUint32(0x200, true), 0x02, 'the old protection');
    assert.deepEqual(query(0x80000), [0x02, 0x1000, MEM_COMMIT, 0x02, 0x40000]);
    assert.deepEqual(query(0x81000), [0x02, 0x1000, MEM_COMMIT, 0x08, 0x40000]);
    assert.equal(fns.VirtualProtect.handler([0x80000, 1, PAGE_NOACCESS, 0x200]), 1);
    assert.deepEqual(access.at(-1), [0x80000, 0x1000, false], 'closed');
    assert.equal(fns.VirtualProtect.handler([0x80000, 0x3000, PAGE_NOACCESS, 0x200]), 0,
        'past the view');

    for (const protection of [0x02, 0x08])
    {
        assert.equal(fns.VirtualAlloc.handler([0x80000, 0x1000, MEM_COMMIT, protection]), 0);
        assert.equal(errors.at(-1), 5, 'a file\'s view: ERROR_ACCESS_DENIED');
    }

    view = { base: 0x80000, length: 0x2000, writable: false, protect: 0x02, anonymous: true,
        pages: new Map([[0x80000, PAGE_NOACCESS]]) };
    assert.equal(fns.VirtualAlloc.handler([0x80010, 0xff0, MEM_COMMIT, 0x08]), 0x80000);
    assert.deepEqual(access.at(-1), [0x80000, 0x1000, true], 'opened');
    assert.deepEqual(query(0x80000), [0x02, 0x1000, MEM_COMMIT, 0x08, 0x40000]);
    assert.equal(fns.VirtualAlloc.handler([0x80000, 0x1000, MEM_COMMIT, 0x04]), 0,
        'not writable');
    assert.equal(errors.at(-1), ERROR_INVALID_PARAMETER);
});

test('a written copy-on-write page is the process\'s own, read-write', ()=>{
    // Wine's kernel32:virtual (test_mapping): after a write to a
    // PAGE_WRITECOPY page VirtualQuery answers it PAGE_READWRITE, a run of its
    // own, and PAGE_EXECUTE_WRITECOPY turns PAGE_EXECUTE_READWRITE; asked to
    // be copy-on-write again, a copied page stays read-write. The engine's
    // watch stands in for cork's page marks: a page is written when the test
    // says so, a watch sees what is written after it begins, and take answers
    // each page once.
    /** @type {Set<number>} */
    const marks = new Set();
    /** @type {number[][]} */
    const watched = [];
    /** @type {any} */
    const view = { base: 0x80000, length: 0x3000, writable: false, protect: 0x02,
        pages: new Map(), copies: { watch: undefined } };
    const host = {
        ...fakeHost({ base: 0x10000, size: 0x40000 }),
        setLastError: ()=>{},
        viewAt: (/** @type {number} */ at)=>(at >= 0x80000 && at < 0x83000 ? view : null),
        pageAccess: ()=>true,
        /** @param {number} from @param {number} length */
        watchWrites: (from, length)=>{
            watched.push([from, length]);
            marks.clear();
            return { take: (/** @type {number} */ address, /** @type {number} */ bytes)=>{
                const pages = [...marks].filter(page=>page >= address >>> 12
                    && page < Math.ceil((address + bytes) / PAGE_SIZE));
                pages.forEach(page=>marks.delete(page));
                return pages;
            } };
        },
    };
    const fns = createHeapFunctions(host);
    const data = new DataView(host.bytes.buffer);
    /** @param {number} at */
    const query = at=>{
        assert.equal(fns.VirtualQuery.handler([at, 0x100, MBI.SIZE]), MBI.SIZE);
        return [MBI.RegionSize, MBI.Protect].map(field=>data.getUint32(0x100 + field, true));
    };

    // A read-only view's page written before it was copy-on-write is no copy.
    marks.add(0x80);
    assert.equal(fns.VirtualProtect.handler([0x80000, 0x3000, 0x08, 0x200]), 1);
    assert.deepEqual(watched, [[0x80000, 0x3000]], 'watched from the first copy-on-write page');
    assert.deepEqual(query(0x80000), [0x3000, 0x08]);

    marks.add(0x81);
    assert.deepEqual(query(0x80000), [0x1000, 0x08]);
    assert.deepEqual(query(0x81000), [0x1000, 0x04], 'written: its own copy');
    assert.deepEqual(query(0x82000), [0x1000, 0x08]);
    assert.equal(fns.VirtualProtect.handler([0x81000, 1, 0x08, 0x200]), 1);
    assert.equal(data.getUint32(0x200, true), 0x04, 'the old protection, the copy\'s');
    assert.deepEqual(query(0x81000), [0x1000, 0x04], 'a copy stays read-write');
    assert.equal(fns.VirtualProtect.handler([0x81000, 1, 0x02, 0x200]), 1);
    assert.deepEqual(query(0x81000), [0x1000, 0x02], 'and takes any other protection');
    assert.equal(watched.length, 1, 'one watch for the view');

    // An executable copy-on-write page turns executable read-write.
    view.protect = 0x20;
    assert.equal(fns.VirtualProtect.handler([0x82000, 1, 0x80, 0x200]), 1);
    marks.add(0x82);
    assert.deepEqual(query(0x82000), [0x1000, 0x40]);

    // Where the engine cannot tell writes the page keeps its protection.
    const blind = { ...view, copies: { watch: null }, pages: new Map() };
    const fnsBlind = createHeapFunctions({ ...host, viewAt: ()=>blind });
    marks.add(0x80);
    assert.equal(fnsBlind.VirtualProtect.handler([0x80000, 1, 0x08, 0x200]), 1);
    assert.equal(fnsBlind.VirtualQuery.handler([0x80000, 0x100, MBI.SIZE]), MBI.SIZE);
    assert.equal(data.getUint32(0x100 + MBI.Protect, true), 0x08);
});

test('VirtualQuery of a copy-on-write view looks at the writes of the run it answers, not the'
    + ' view', ()=>{
    // A 4096-page copy-on-write view, one page written: a query of it takes
    // the marks of its own page and the next, and one past the written page
    // takes only around it, so a look costs what its answer covers.
    const PAGES = 4096;
    /** @type {Set<number>} */
    const marks = new Set();
    /** @type {number} */
    let looked = 0;
    /** @type {any} */
    const view = { base: 0x1000000, length: PAGES * PAGE_SIZE, writable: false, protect: 0x08,
        pages: new Map(), copies: { watch: {
            take: (/** @type {number} */ address, /** @type {number} */ bytes)=>{
                looked += Math.ceil(bytes / PAGE_SIZE);
                const pages = [...marks].filter(page=>page >= address >>> 12
                    && page < Math.ceil((address + bytes) / PAGE_SIZE));
                pages.forEach(page=>marks.delete(page));
                return pages;
            },
        } } };
    const host = {
        ...fakeHost({ base: 0x10000, size: 0x40000 }),
        setLastError: ()=>{},
        viewAt: (/** @type {number} */ at)=>(at >= view.base && at < view.base + view.length
            ? view : null),
        pageAccess: ()=>true,
    };
    const fns = createHeapFunctions(host);
    const data = new DataView(host.bytes.buffer);
    /** @param {number} at */
    const query = at=>{
        looked = 0;
        assert.equal(fns.VirtualQuery.handler([at, 0x100, MBI.SIZE]), MBI.SIZE);
        return [MBI.RegionSize, MBI.Protect].map(field=>data.getUint32(0x100 + field, true));
    };
    const written = (view.base >>> 12) + 10;
    marks.add(written);
    assert.deepEqual(query(written * PAGE_SIZE), [PAGE_SIZE, 0x04], 'its own copy');
    assert.ok(looked <= 2, `${looked} pages looked at for a run of one`);
    assert.deepEqual(query(view.base), [10 * PAGE_SIZE, 0x08]);
    assert.ok(looked <= 2 * 10 + 1, `${looked} pages looked at for a run of ten`);
    assert.deepEqual(query((written + 1) * PAGE_SIZE), [(PAGES - 11) * PAGE_SIZE, 0x08],
        'the rest of the view, still copy-on-write');
    // Who asks of a buffer is told to its end, and no page past it is looked at.
    looked = 0;
    const from = (written + 1) * PAGE_SIZE;
    const run = createPageRun();
    /** @type {any} */ (fns)[PAGE_STATE](from, from + 2 * PAGE_SIZE, run);
    assert.deepEqual([...run], [0x1000, 0x08, from + 2 * PAGE_SIZE]);
    assert.ok(looked <= 3, `${looked} pages looked at for a buffer of two`);
});

test('an image\'s view answers its sections and takes any protection, writes as copies', ()=>{
    // Wine's kernel32:virtual (test_mapping, SEC_IMAGE): the view's
    // AllocationProtect is PAGE_EXECUTE_WRITECOPY and its type MEM_IMAGE,
    // the headers read-only and each section its own protection; any
    // protection is taken, a writable one as its copy-on-write form; a
    // commit over it is ERROR_ACCESS_DENIED.
    /** @type {number[]} */
    const errors = [];
    const view = { base: 0x80000, length: 0x3000, writable: false, protect: 0x80,
        anonymous: false, pages: new Map(),
        sections: [{ start: 0x1000, end: 0x2000, protect: 0x20 },
            { start: 0x2000, end: 0x3000, protect: 0x08 }] };
    const host = {
        ...fakeHost({ base: 0x10000, size: 0x40000 }),
        setLastError: (/** @type {number} */ code)=>errors.push(code),
        viewAt: (/** @type {number} */ at)=>(at >= 0x80000 && at < 0x83000 ? view : null),
        pageAccess: ()=>true,
    };
    const fns = createHeapFunctions(host);
    const data = new DataView(host.bytes.buffer);
    /** @param {number} at */
    const query = at=>{
        assert.equal(fns.VirtualQuery.handler([at, 0x100, MBI.SIZE]), MBI.SIZE);
        return [MBI.AllocationProtect, MBI.RegionSize, MBI.Protect, MBI.Type]
            .map(field=>data.getUint32(0x100 + field, true));
    };
    const MEM_IMAGE = 0x1000000;
    assert.deepEqual(query(0x80000), [0x80, 0x1000, 0x02, MEM_IMAGE], 'the headers');
    assert.deepEqual(query(0x81000), [0x80, 0x1000, 0x20, MEM_IMAGE], 'code');
    assert.equal(fns.VirtualProtect.handler([0x80000, 1, 0x04, 0x200]), 1);
    assert.equal(data.getUint32(0x200, true), 0x02, 'the old protection');
    assert.deepEqual(query(0x80000), [0x80, 0x1000, 0x08, MEM_IMAGE], 'its own copy');
    assert.equal(fns.VirtualProtect.handler([0x80000, 1, 0x40, 0x200]), 1);
    assert.equal(data.getUint32(0x200, true), 0x08);
    assert.deepEqual(query(0x80000), [0x80, 0x1000, 0x80, MEM_IMAGE]);
    assert.equal(fns.VirtualProtect.handler([0x81000, 1, 0x08, 0x200]), 1);
    assert.deepEqual(query(0x81000), [0x80, 0x2000, 0x08, MEM_IMAGE],
        'a run of one protection spans sections');
    assert.equal(fns.VirtualAlloc.handler([0x80000, 0x1000, MEM_COMMIT, 0x08]), 0);
    assert.equal(errors.at(-1), 5, 'ERROR_ACCESS_DENIED');
});

test('VirtualQuery inside a reservation answers the reservation, page by page as committed',
    ()=>{
        // Wine's VirtualAlloc test: a reservation is its own allocation, its
        // pages are reserved until committed, and a query answers the run of
        // pages that share the state of the one asked about.
        const { fns, query } = arenaQuery();
        const reserved = fns.VirtualAlloc.handler([0, 2 * GRANULARITY, MEM_RESERVE, 1]);
        assert.notEqual(reserved, 0);
        assert.equal(fns.VirtualAlloc.handler([reserved + 0x1000, 0x1000, MEM_COMMIT, 4]),
            reserved + 0x1000);

        assert.deepEqual(query(reserved), { base: reserved, allocationBase: reserved,
            size: 0x1000, state: MEM_RESERVE, protect: 0 });
        assert.deepEqual(query(reserved + 0x1234), { base: reserved + 0x1000,
            allocationBase: reserved, size: 0x1000, state: MEM_COMMIT, protect: 4 },
        'the protection it was committed with');
        assert.deepEqual(query(reserved + 0x8000), { base: reserved + 0x8000,
            allocationBase: reserved, size: 2 * GRANULARITY - 0x8000, state: MEM_RESERVE,
            protect: 0 });

        assert.equal(fns.VirtualFree.handler([reserved + 0x1000, 0x1000, MEM_DECOMMIT]), 1);
        assert.equal(query(reserved).size, 2 * GRANULARITY, 'decommitted, it is reserved again');

        const committed = fns.VirtualAlloc.handler([0, 0x1000, MEM_COMMIT, 4]);
        assert.deepEqual(query(committed), { base: committed, allocationBase: committed,
            size: 0x1000, state: MEM_COMMIT, protect: 4 });
    });

test('a reservation\'s pages read back the protection they were last given', ()=>{
    // Wine's kernel32:virtual: VirtualQuery answers each page's protection,
    // a run split where it changes, and VirtualProtect hands back the old
    // one; a protection that is no base one, or copy-on-write for private
    // memory, is refused.
    const { fns, query, memory } = arenaQuery();
    const base = fns.VirtualAlloc.handler([0, 0x3000, MEM_COMMIT, 2]);
    assert.notEqual(base, 0);
    assert.equal(query(base).protect, 2);
    assert.equal(query(base).size, 0x3000);
    assert.equal(fns.VirtualProtect.handler([base + 0x1000, 0x1000, 0x20, 0x40]), 1);
    assert.equal(memory.view.getUint32(0x40, true), 2, 'the old protection');
    assert.deepEqual([query(base).size, query(base + 0x1000).protect,
        query(base + 0x1000).size, query(base + 0x2000).protect], [0x1000, 0x20, 0x1000, 2]);
    assert.equal(fns.VirtualProtect.handler([base, 0x1000, 0x40, 0x40]), 1);
    assert.equal(memory.view.getUint32(0x40, true), 2);
    for (const refused of [0, 0x03, 0x08, 0x80, 0x101, 0x800])
    {
        assert.equal(fns.VirtualAlloc.handler([0, 0x1000, MEM_COMMIT, refused]), 0,
            `0x${refused.toString(16)}`);
        assert.equal(fns.VirtualProtect.handler([base, 0x1000, refused, 0x40]), 0,
            `0x${refused.toString(16)}, protected`);
    }
    assert.notEqual(fns.VirtualAlloc.handler([0, 0x1000, MEM_COMMIT, 0x104]), 0,
        'a guard page is a base one with a modifier');

    // A reserved page has no protection to change: the range is refused
    // whole, and committing it later starts from what the commit gives.
    const reserved = fns.VirtualAlloc.handler([0, 0x2000, MEM_RESERVE, 1]);
    assert.equal(query(reserved).state, MEM_RESERVE);
    assert.equal(query(reserved).protect, 0);
    assert.equal(fns.VirtualProtect.handler([reserved, 0x1000, 2, 0x40]), 0);
    assert.equal(fns.VirtualAlloc.handler([reserved, 0x1000, MEM_COMMIT, 1]), reserved);
    assert.equal(fns.VirtualProtect.handler([reserved, 0x2000, 2, 0x40]), 0,
        'half of it still reserved');
    assert.equal(fns.VirtualProtect.handler([reserved, 0x1000, 2, 0x40]), 1);
    assert.equal(memory.view.getUint32(0x40, true), 1, 'PAGE_NOACCESS, as committed');
});

test('VirtualQuery says free only where VirtualAlloc can reserve', ()=>{
    // "Free pages ... available to be allocated": an address the arena does
    // not reach cannot be reserved, and a walker looking for room to reserve
    // must not be sent there.
    const { fns, query } = arenaQuery();
    const inside = RESERVING_ARENA.base + 2 * GRANULARITY;
    assert.equal(query(inside).state, MEM_FREE);
    assert.equal(fns.VirtualAlloc.handler([inside, GRANULARITY, MEM_RESERVE, 1]), inside);

    const above = RESERVING_ARENA.base + RESERVING_ARENA.size + GRANULARITY;
    assert.equal(query(above).state, MEM_RESERVE);
    assert.equal(fns.VirtualAlloc.handler([above, GRANULARITY, MEM_RESERVE, 1]), 0);
    assert.equal(query(0x3000).state, MEM_RESERVE, 'below the arena too');
});

test('VirtualQuery at or above the top of user address space is refused, not answered as free',
    ()=>{
        // Windows: NtQueryVirtualMemory refuses an address at or above
        // lpMaximumApplicationAddress; VirtualQueryEx turns that into
        // 0 / ERROR_INVALID_PARAMETER, which is what stops a walker there.
        /** @type {number[]} */
        const errors = [];
        /** @param {number} e */
        const setLastError = e=>{ errors.push(e); };
        const host = { ...regionHost([]), setLastError };
        const fns = createHeapFunctions(host);
        const buffer = host.arena.base;

        assert.equal(fns.VirtualQuery.handler([0x80001000, buffer, MBI.SIZE]), 0,
            'an address above the limit is refused outright, not answered as a huge free region');
        assert.deepEqual(errors, [ERROR_INVALID_PARAMETER]);
    });

test('VirtualProtect with nowhere to write the old protection fails with ERROR_NOACCESS', ()=>{
    // Wine's kernel32 virtual test_VirtualProtect: the old protection is not
    // optional, and nothing is changed without it.
    /** @type {number[]} */
    const errors = [];
    const host = { ...fakeHost(RESERVING_ARENA), setLastError: (/** @type {number} */ code)=>
        errors.push(code) };
    const fns = createHeapFunctions(host);
    const base = fns.VirtualAlloc.handler([0, 4096, 0x3000, 0x04]);
    assert.notEqual(base, 0);
    assert.equal(fns.VirtualProtect.handler([base, 4096, 0x02, 0]), 0);
    assert.deepEqual(errors, [998]);
});

test('the Ex forms act on the running process, and refuse any other', ()=>{
    /** @type {number[]} */
    const errors = [];
    const host = { ...fakeHost(RESERVING_ARENA), setLastError: (/** @type {number} */ code)=>
        errors.push(code) };
    const fns = createHeapFunctions(host);
    const self = 0xffffffff;

    // In this process the answer is at once, a number.
    const base = /** @type {number} */ (fns.VirtualAllocEx.handler(
        [self, 0, 0x8000, 0x1000, 0x40]));
    assert.notEqual(base, 0);
    assert.equal(fns.VirtualQueryEx.handler([self, base, 0x100, 28]), 28);
    assert.equal(fns.VirtualProtectEx.handler([self, base, 4096, 0x04, 0x200]), 1);
    assert.equal(fns.VirtualFreeEx.handler([0, base, 0, 0x8000]), 0, 'no process at all');
    assert.equal(fns.VirtualAllocEx.handler([0, 0, 0x8000, 0x1000, 0x40]), 0);
    assert.deepEqual(errors, [6, 6], 'ERROR_INVALID_HANDLE, as Windows says for NULL');
    assert.equal(fns.VirtualFreeEx.handler([self, base, 0, 0x8000]), 1);

    assert.equal(fns.VirtualAllocEx.handler([0x44, 0, 0x8000, 0x1000, 0x40]), 0,
        'a child\'s address space does not exist before it runs');
    assert.equal(argBytesOf(fns.VirtualAllocEx), 20);
    assert.equal(argBytesOf(fns.VirtualFreeEx), 16);
    assert.equal(argBytesOf(fns.VirtualProtectEx), 20);
    assert.equal(argBytesOf(fns.VirtualQueryEx), 16);
});

test('GetWriteWatch tells every committed page written where the engine cannot tell writes', ()=>{
    // No watchWrites: the answer errs on the side a collector can live with:
    // it rescans more than it must, never less.
    const MEM_WRITE_WATCH = 0x200000;
    const ERROR_NOACCESS = 998;
    const FAILED = 0xffffffff;
    const { host, errors, fns } = recording();
    const view = new DataView(host.bytes.buffer);
    const base = fns.VirtualAlloc.handler([0, 3 * PAGE_SIZE, MEM_RESERVE | MEM_WRITE_WATCH, 0x04]);
    assert.notEqual(base, 0);
    /** @param {number} from @param {number} size @param {number} room */
    const watch = (from, size, room)=>{
        view.setUint32(0x100, room, true);
        return fns.GetWriteWatch.handler([0, from, size, 0x200, 0x100, 0x104]);
    };
    assert.equal(watch(base, 3 * PAGE_SIZE, 64), 0);
    assert.equal(view.getUint32(0x100, true), 0, 'nothing committed, nothing written');

    fns.VirtualAlloc.handler([base + PAGE_SIZE, 2 * PAGE_SIZE, MEM_COMMIT, 0x04]);
    assert.equal(watch(base, 3 * PAGE_SIZE, 64), 0);
    assert.equal(view.getUint32(0x100, true), 2);
    assert.deepEqual([view.getUint32(0x200, true), view.getUint32(0x204, true)],
        [base + PAGE_SIZE, base + 2 * PAGE_SIZE]);
    assert.equal(view.getUint32(0x104, true), PAGE_SIZE, 'the granularity is a page');
    assert.equal(watch(base, 3 * PAGE_SIZE, 1), 0);
    assert.equal(view.getUint32(0x100, true), 1, 'no more than there is room for');
    assert.equal(fns.ResetWriteWatch.handler([base, PAGE_SIZE]), 0);

    assert.equal(watch(base, 3 * PAGE_SIZE, 0), FAILED, 'no room at all');
    assert.equal(errors.at(-1), ERROR_INVALID_PARAMETER);
    assert.equal(fns.GetWriteWatch.handler([0, base, PAGE_SIZE, 0x200, 0, 0x104]), FAILED);
    assert.equal(errors.at(-1), ERROR_NOACCESS, 'nowhere to say how many');
    assert.equal(watch(base, 0, 64), FAILED, 'an empty range');
    assert.equal(watch(base + 2 * PAGE_SIZE, GRANULARITY, 64), FAILED, 'past the reservation');
    const plain = fns.VirtualAlloc.handler([0, PAGE_SIZE, MEM_RESERVE | MEM_COMMIT, 0x04]);
    assert.equal(watch(plain, PAGE_SIZE, 64), FAILED, 'a reservation made without the watch');
    assert.equal(fns.ResetWriteWatch.handler([plain, PAGE_SIZE]), FAILED);
    fns.VirtualFree.handler([base, 0, MEM_RELEASE]);
    assert.equal(watch(base, PAGE_SIZE, 64), FAILED, 'a released reservation is watched no more');
});

test('GetWriteWatch tells the pages written since the reset, and RESET starts them over', ()=>{
    // The engine's watch stands in for cork's page marks: a page is written
    // when the test says so, and take answers each page once.
    const MEM_WRITE_WATCH = 0x200000;
    const WRITE_WATCH_FLAG_RESET = 1;
    /** @type {Set<number>} */
    const marks = new Set();
    /** @type {number[][]} */
    const asked = [];
    const host = { ...fakeHost(RESERVING_ARENA), setLastError: ()=>{},
        /** @param {number} from @param {number} length */
        watchWrites: (from, length)=>{
            asked.push([from, length]);
            return { take: (/** @type {number} */ address, /** @type {number} */ bytes)=>{
                const pages = [...marks].filter(page=>page >= address >>> 12
                    && page < Math.ceil((address + bytes) / PAGE_SIZE));
                pages.forEach(page=>marks.delete(page));
                return pages;
            } };
        } };
    const fns = createHeapFunctions(host);
    const view = new DataView(host.bytes.buffer);
    const base = fns.VirtualAlloc.handler([0, 4 * PAGE_SIZE,
        MEM_RESERVE | MEM_COMMIT | MEM_WRITE_WATCH, 0x04]);
    /** @param {number} flags @returns {number[]} */
    const told = flags=>{
        view.setUint32(0x100, 64, true);
        assert.equal(fns.GetWriteWatch.handler([flags, base, 4 * PAGE_SIZE, 0x200, 0x100, 0x104]),
            0);
        return Array.from({ length: view.getUint32(0x100, true) },
            (_, at)=>(view.getUint32(0x200 + 4 * at, true) - base) / PAGE_SIZE);
    };
    // Watched from the reservation on, as Windows' is: nothing written yet
    // (Wine's virtual.c test_write_watch).
    assert.deepEqual(asked, [[base, GRANULARITY]], 'one watch over the whole reservation');
    assert.deepEqual(told(0), [], 'nothing written since it was made');
    marks.add((base >>> 12) + 1);
    assert.deepEqual(told(0), [1], 'the one page written');
    assert.equal(fns.ResetWriteWatch.handler([base, 4 * PAGE_SIZE]), 0);
    assert.deepEqual(told(0), [], 'nothing written since the reset');

    marks.add((base >>> 12) + 1).add((base >>> 12) + 3);
    assert.deepEqual(told(0), [1, 3]);
    assert.deepEqual(told(0), [1, 3], 'without RESET a page stays written');
    assert.deepEqual(told(WRITE_WATCH_FLAG_RESET), [1, 3]);
    assert.deepEqual(told(0), [], 'RESET took them');

    marks.add((base >>> 12) + 2);
    assert.equal(fns.ResetWriteWatch.handler([base + 2 * PAGE_SIZE, PAGE_SIZE]), 0);
    marks.add(base >>> 12);
    assert.deepEqual(told(0), [0], 'ResetWriteWatch takes its range alone');
    assert.equal(asked.length, 1);
});

test('GetWriteWatch in a 64-bit process writes its PVOID array and ULONG_PTR count whole', ()=>{
    // lpAddresses is PVOID* and lpdwCount ULONG_PTR*: eight bytes each at 64 bits. Every byte of
    // both starts as 0xAA, so a dword write leaves the upper halves as garbage a collector reads
    // as addresses and as a count (the Boehm collector Unity's Mono builds on watches its heap).
    const MEM_WRITE_WATCH = 0x200000;
    const host = { ...fakeHost(RESERVING_ARENA, undefined, 8), pointerSize: 8, setLastError: ()=>{},
        watchWrites: ()=>({ take: (/** @type {number} */ address)=>[(address >>> 12) + 1] }) };
    const fns = createHeapFunctions(host);
    const view = new DataView(host.bytes.buffer);
    const base = fns.VirtualAlloc.handler([0, 4 * PAGE_SIZE,
        MEM_RESERVE | MEM_COMMIT | MEM_WRITE_WATCH, 0x04]);
    host.bytes.fill(0xaa, 0x100, 0x300);
    view.setUint32(0x100, 64, true);
    assert.equal(fns.GetWriteWatch.handler([0, base, 4 * PAGE_SIZE, 0x200, 0x100, 0x180]), 0);
    // The watch tells the second page of what it is asked for.
    assert.equal(view.getBigUint64(0x100, true), 1n, 'the count, all eight bytes');
    assert.equal(view.getBigUint64(0x200, true), BigInt(base + PAGE_SIZE),
        'the address, all eight bytes');
    assert.equal(view.getBigUint64(0x208, true), 0xaaaaaaaaaaaaaaaan, 'nothing past the answer');
    assert.equal(view.getUint32(0x180, true), PAGE_SIZE, 'the granularity is a DWORD');
    assert.equal(view.getUint32(0x184, true), 0xaaaaaaaa, 'and only a DWORD');
});

test('a 64-bit process\'s SIZE_T past 4 GiB is refused whole where there is no room for it, not'
    + ' taken by its low half', async()=>{
    // VirtualAlloc(4 GiB + 64 KiB) was a 64 KiB reservation, HeapAlloc of 4 GiB + 16 a block of 16.
    /** @type {number[]} */
    const errors = [];
    const host = { ...fakeHost(RESERVING_ARENA, undefined, 8), pointerSize: 8,
        setLastError: (/** @type {number} */ code)=>errors.push(code) };
    const fns = /** @type {Record<string, any>} */ (createHeapFunctions(host));
    const call = async(/** @type {string} */ name, /** @type {number[]} */ ...values)=>
        Number(await longCall(fns[name], values));
    const [PAST, MEM_RESERVE_COMMIT, SELF] = [2 ** 32, 0x3000, 0xffffffff];
    assert.equal(await call('VirtualAlloc', 0, PAST + 0x10000, MEM_RESERVE_COMMIT, 4), 0);
    assert.equal(errors.at(-1), 8, 'ERROR_NOT_ENOUGH_MEMORY');
    assert.equal(await call('VirtualAllocEx', SELF, 0, PAST + 0x10000, MEM_RESERVE_COMMIT, 4), 0,
        'VirtualAllocEx');
    const heap = fns.GetProcessHeap.handler();
    assert.equal(await call('HeapAlloc', heap, 0, PAST + 16), 0, 'HeapAlloc');
    const block = await call('HeapAlloc', heap, 0, 16);
    assert.notEqual(block, 0);
    assert.equal(await call('HeapReAlloc', heap, 0, block, PAST + 32), 0, 'HeapReAlloc');
    assert.equal(await call('HeapSize', heap, 0, block), 16, 'the block left as it was');
    const base = await call('VirtualAlloc', 0, 0x10000, MEM_RESERVE_COMMIT, 4);
    assert.notEqual(base, 0);
    assert.equal(await call('VirtualFree', base, PAST + 0x1000, MEM_DECOMMIT), 0, 'VirtualFree');
    assert.equal(errors.at(-1), 487, 'ERROR_INVALID_ADDRESS, as of any range past its end');
    assert.equal(await call('VirtualProtect', base, PAST + 0x1000, 2, 0x100000), 0,
        'VirtualProtect');
    assert.equal(await call('DiscardVirtualMemory', base, PAST), 87, 'whole, it is no empty range');
});

test('a 64-bit process reserves more than 4 GiB, and commits, protects and frees all through it',
    async()=>{
        const arena = { base: 0x200000, size: 2 ** 34 - 0x200000, split: 2 ** 32 };
        const host = { ...fakeHost(arena, 0x400000, 8), pointerSize: 8, back: ()=>true };
        const { fill } = host.guest;
        // Zeroes where no frame is are none, as cork's `fillData` has it.
        host.guest.fill = (at, value, length)=>{
            const held = at < host.bytes.length;
            assert.ok(held || value === 0);
            return held ? fill(at, value, length) : undefined;
        };
        const fns = /** @type {Record<string, any>} */ (createHeapFunctions(host));
        const call = async(/** @type {string} */ name, /** @type {number[]} */ ...values)=>
            Number(await longCall(fns[name], values));
        const [SELF, OUT] = [0xffffffff, 0x100000];
        const view = new DataView(host.bytes.buffer);
        const span = 5 * 2 ** 30 + 0x20000;
        for (const [name, ...before] of /** @type {[string, ...number[]][]} */ ([['VirtualAlloc'],
            ['VirtualAllocEx', SELF], ['VirtualAlloc2', 0]]))
        {
            const rest = name === 'VirtualAlloc2' ? [0, 0] : [];
            const base = await call(name, ...before, 0, span, MEM_RESERVE, 4, ...rest);
            assert.equal(base, 2 ** 32, name);
            const far = base + span - 0x10000;
            assert.equal(await call('VirtualAlloc', far, 0x10000, MEM_COMMIT, 4), far,
                'a commit in its last granule');
            assert.equal(await call('VirtualQuery', base, OUT, 48), 48);
            assert.equal(Number(view.getBigUint64(OUT + 24, true)), span - 0x10000,
                'all before it reserved, in one run');
            assert.equal(await call('VirtualAlloc', base, span, MEM_COMMIT, 4), base);
            assert.equal(await call('VirtualProtect', base, span, 2, OUT), 1);
            assert.equal(await call('VirtualQuery', far, OUT, 48), 48);
            assert.equal(view.getUint32(OUT + 36, true), 2, 'PAGE_READONLY to its end');
            assert.equal(await call('VirtualFree', base, span - 0x10000, MEM_DECOMMIT), 1);
            assert.equal(await call('VirtualQuery', far, OUT, 48), 48);
            assert.equal(view.getUint32(OUT + 32, true), MEM_COMMIT, 'the rest stays');
            assert.equal(await call('VirtualFree', base, 0, MEM_RELEASE), 1);
        }
        // MEM_ADDRESS_REQUIREMENTS: its bounds and alignment are read whole too.
        const [list, requirements] = [0x101000, 0x102000];
        view.setBigUint64(list, 1n, true);
        view.setBigUint64(list + 8, BigInt(requirements), true);
        for (const [lowest, highest] of [[2 ** 33, 0], [2 ** 32, 2 ** 34 - 1], [0, 2 ** 32 - 1],
            [0x40000000, 0x4000ffff]])
        {
            [lowest, highest, 0].forEach((value, at)=>
                view.setBigUint64(requirements + at * 8, BigInt(value), true));
            const at = await call('VirtualAlloc2', 0, 0, 0x10000, MEM_RESERVE, 4, list, 1);
            assert.ok(at !== 0 && at >= lowest && at + 0xffff <= (highest || 2 ** 34),
                `0x${at.toString(16)} from 0x${lowest.toString(16)}`);
        }
        const heap = await call('HeapCreate', 0, 0, 2 ** 32 + 0x2000);
        assert.notEqual(await call('HeapAlloc', heap, 0, 0x8000), 0, 'its maximum is whole');
    });

test('GetWriteWatch over the write clock: every page written since its last report or reset '
    + 'is told, against a model of Windows, in seeded runs', ()=>{
    // A collector's background marking (the .NET runtime's) rescans what
    // GetWriteWatch tells; a page written and not told is an object it never
    // revisits. The engine's marks are cork's (`takeWrites`: written since
    // armed, each take arming again), the clock the cpu layer's; another
    // watch over the same pages (the graphics recorder's) takes too.
    const MEM_WRITE_WATCH = 0x200000;
    const RESET = 1;
    let seed = 0x9e37;
    /** @param {number} n */
    const next = n=>{
        seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
        return (seed >>> 8) % n;
    };
    for (let run = 0; run < 40; run++)
    {
        /** The pages armed and not written since (cork's WATCH), by page. @type {Set<number>} */
        const armed = new Set();
        /** @param {number} page */
        const store = page=>armed.delete(page);
        const host = fakeHost(RESERVING_ARENA);
        // The host's own writes mark what they reach, as cork's do.
        host.onWrite((address, length)=>{
            for (let page = address >>> 12; page <= (address + length - 1) >>> 12; page++)
            {
                store(page);
            }
        });
        const clock = createWriteClock({
            take: (first, last, written)=>{
                let count = 0;
                for (let page = first; page <= last; page++)
                {
                    if (!armed.has(page))
                    {
                        written[count++] = page;
                        armed.add(page);
                    }
                }
                return count;
            },
            epochs: ()=>[],
        }, testRun);
        const fns = createHeapFunctions({ ...host, setLastError: ()=>{},
            watchWrites: (from, length)=>clock.watch(from, length) });
        const view = new DataView(host.bytes.buffer);
        const pages = 12;
        const base = fns.VirtualAlloc.handler([0, pages * PAGE_SIZE,
            MEM_RESERVE | MEM_WRITE_WATCH, 0x04]);
        assert.notEqual(base, 0);
        const other = clock.watch(base, pages * PAGE_SIZE);
        /** Windows: the committed pages written since their last report with RESET. */
        const model = new Set();
        const committed = new Set();
        for (let step = 0; step < 300; step++)
        {
            const page = next(pages);
            switch (next(8))
            {
                case 0: case 1: case 2:
                    if (committed.has(page))
                    {
                        store((base >>> 12) + page);
                        model.add(page);
                    }
                    break;
                case 3:
                {
                    const count = 1 + next(pages - page);
                    fns.VirtualAlloc.handler([base + page * PAGE_SIZE, count * PAGE_SIZE,
                        MEM_COMMIT, 0x04]);
                    for (let at = page; at < page + count; at++)
                    {
                        // A page committed again after a decommit is zeroes,
                        // written as far as a watch knows; a fresh one may be
                        // told or not, and the model does not ask.
                        committed.add(at);
                    }
                    break;
                }
                case 4:
                    fns.VirtualFree.handler([base + page * PAGE_SIZE, PAGE_SIZE, MEM_DECOMMIT]);
                    committed.delete(page);
                    model.delete(page);
                    break;
                case 5:
                    other.take(base, pages * PAGE_SIZE);
                    break;
                case 6:
                {
                    const from = next(pages);
                    const count = 1 + next(pages - from);
                    assert.equal(fns.ResetWriteWatch.handler([base + from * PAGE_SIZE,
                        count * PAGE_SIZE]), 0);
                    for (let at = from; at < from + count; at++)
                    {
                        model.delete(at);
                    }
                    break;
                }
                default:
                {
                    const flags = next(2) === 0 ? RESET : 0;
                    const room = 1 + next(pages);
                    // The collector's loop: on from past the last page told
                    // while the room was filled.
                    let from = base;
                    /** @type {number[]} */
                    const told = [];
                    for (;;)
                    {
                        view.setUint32(0x100, room, true);
                        assert.equal(fns.GetWriteWatch.handler([flags, from,
                            base + pages * PAGE_SIZE - from, 0x200, 0x100, 0x104]), 0);
                        const count = view.getUint32(0x100, true);
                        for (let at = 0; at < count; at++)
                        {
                            told.push((view.getUint32(0x200 + 4 * at, true) - base) / PAGE_SIZE);
                        }
                        if (count < room || told.at(-1) === pages - 1)
                        {
                            break;
                        }
                        from = base + ((told.at(-1) ?? 0) + 1) * PAGE_SIZE;
                    }
                    for (const written of model)
                    {
                        assert.ok(told.includes(written), `run ${run} step ${step}: page ${
                            written} written and not told (${told})`);
                    }
                    if (flags === RESET)
                    {
                        told.forEach(at=>model.delete(at));
                    }
                }
            }
        }
    }
});

test('kernel32\'s Rtl memory routines move, zero and fill, overlap either way', ()=>{
    const { host, fns: typed } = setup();
    const fns = /** @type {any} */ (typed);
    const at = ARENA.base;
    host.bytes.set([1, 2, 3, 4, 5, 6, 7, 8], at);
    assert.equal(argBytesOf(fns.RtlMoveMemory), 12);
    fns.RtlMoveMemory.handler([at + 2, at, 6]);
    assert.deepEqual([...host.bytes.subarray(at, at + 8)], [1, 2, 1, 2, 3, 4, 5, 6],
        'forward over itself, as memmove');
    fns.RtlMoveMemory.handler([at, at + 2, 6]);
    assert.deepEqual([...host.bytes.subarray(at, at + 8)], [1, 2, 3, 4, 5, 6, 5, 6],
        'and backward');

    assert.equal(argBytesOf(fns.RtlFillMemory), 12);
    fns.RtlFillMemory.handler([at, 3, 0x1ab]);
    assert.deepEqual([...host.bytes.subarray(at, at + 4)], [0xab, 0xab, 0xab, 4],
        'the fill comes last, and only its low byte');
    assert.equal(argBytesOf(fns.RtlZeroMemory), 8);
    fns.RtlZeroMemory.handler([at, 2]);
    assert.deepEqual([...host.bytes.subarray(at, at + 4)], [0, 0, 0xab, 4]);

    const before = host.written();
    fns.RtlMoveMemory.handler([at, at + 4, 0]);
    fns.RtlZeroMemory.handler([at, 0]);
    assert.equal(host.written(), before, 'a length of zero touches nothing');
});

test('GlobalCompact, LocalCompact and LocalShrink answer the process heap\'s largest free block',
    ()=>{
        const fns = /** @type {any} */ (setup().fns);
        const heap = fns.GetProcessHeap.handler([]);
        const largest = fns.HeapCompact.handler([heap, 0]);
        assert.ok(largest > 0);
        assert.equal(fns.GlobalCompact.handler([0]), largest);
        assert.equal(fns.LocalCompact.handler([0]), largest);
        assert.equal(fns.LocalShrink.handler([0, 0]), largest);
        assert.deepEqual([argBytesOf(fns.GlobalCompact), argBytesOf(fns.LocalCompact),
            argBytesOf(fns.LocalShrink)], [4, 4, 8]);
        fns.HeapAlloc.handler([heap, 0, 0x100]);
        assert.ok(fns.GlobalCompact.handler([0]) < largest, 'and it is measured, not fixed');
    });

test('the block an address falls inside is the one a walk over every live block finds,'
    + ' whatever was allocated and freed before', ()=>{
    // The allocator answers from blocks kept in address order; the walk is the
    // answer by definition. Seeded, so a failure names the program that makes it.
    for (let seed = 1; seed <= 20; seed++)
    {
        let state = seed;
        const next = (/** @type {number} */ below)=>{
            state ^= state << 13;
            state ^= state >>> 17;
            state ^= state << 5;
            return (state >>> 0) % below;
        };
        const base = 0x100000;
        const size = 0x400000;
        const allocator = createHeapAllocator({ base, size });
        /** @type {number[]} */
        const held = [];
        for (let step = 0; step < 600; step++)
        {
            if (held.length > 0 && next(3) === 0)
            {
                const [address] = held.splice(next(held.length), 1);
                assert.equal(allocator.free(address), true);
            }
            else
            {
                const address = allocator.allocate(8 + next(0x3000));
                if (address !== 0)
                {
                    held.push(address);
                }
            }
            const probe = base + next(size);
            const walked = held.map(address=>/** @type {any} */ (allocator.block(address)))
                .find(block=>probe >= block.address && probe < block.address + block.capacity)
                ?? null;
            assert.equal(allocator.blockContaining(probe), walked,
                `seed ${seed}, step ${step}, address 0x${probe.toString(16)}`);
        }
    }
});

test('the VirtualQuery answer for an arena page outside every reservation is the one a walk'
    + ' over every free span and every reservation gives', ()=>{
    const PAGE = 4096;
    const roundUp = (/** @type {number} */ v, /** @type {number} */ to)=>Math.ceil(v / to) * to;
    /** The answer as it was: every free span, then every reservation and span. */
    /**
     * @param {any} allocator @param {number} page @param {number} arenaEnd
     * @param {Set<number>} reservations
     */
    const walked = (allocator, page, arenaEnd, reservations)=>{
        /** @type {{ base: number, size: number }[]} */
        const spans = allocator.freeSpans();
        const free = spans.find(span=>span.base <= page && span.base + span.size >= page + PAGE);
        if (free)
        {
            return { free: true, end: ((free.base + free.size) & ~(PAGE - 1)) >>> 0 };
        }
        let end = arenaEnd;
        for (const reservation of reservations)
        {
            if (reservation > page && reservation < end)
            {
                end = reservation;
            }
        }
        for (const span of spans)
        {
            const first = roundUp(span.base, PAGE);
            if (first > page && first + PAGE <= span.base + span.size && first < end)
            {
                end = first;
            }
        }
        return { free: false, end };
    };
    for (let seed = 1; seed <= 20; seed++)
    {
        let state = seed;
        const next = (/** @type {number} */ below)=>{
            state ^= state << 13;
            state ^= state >>> 17;
            state ^= state << 5;
            return (state >>> 0) % below;
        };
        const base = 0x100000;
        const size = 0x200000;
        const allocator = createHeapAllocator({ base, size });
        const reserve = {};
        const heap = {};
        /** @type {number[]} */
        const held = [];
        const reservations = new Set();
        for (let step = 0; step < 400; step++)
        {
            if (held.length > 0 && next(3) === 0)
            {
                const [address] = held.splice(next(held.length), 1);
                reservations.delete(address);
                allocator.free(address);
            }
            else
            {
                const reserving = next(4) === 0;
                const address = allocator.allocate(reserving ? 0x10000 : 8 + next(0x2000),
                    { owner: reserving ? reserve : heap });
                if (address !== 0)
                {
                    held.push(address);
                    if (reserving)
                    {
                        reservations.add(address);
                    }
                }
            }
            const page = (base + next(size)) & ~(PAGE - 1);
            const block = allocator.blockContaining(page);
            if (block && block.owner === reserve)
            {
                continue;
            }
            const at = `seed ${seed}, step ${step}, page 0x${page.toString(16)}`;
            const whole = walked(allocator, page, base + size, reservations);
            const free = freeRunEnd(allocator, page, base, base + size);
            /** @param {number} [until] */
            const used = until=>heapRunEnd(allocator, page, base, base + size,
                one=>one.owner === reserve, until);
            assert.deepEqual(free !== 0 ? { free: true, end: free } : { free: false, end: used() },
                whole, at);
            // Told to a bound: to it at least where the run goes on, and never past the run.
            const until = page + 1 + next(0x8000);
            const told = used(until);
            assert.ok(free !== 0 || told <= whole.end && told >= Math.min(until, whole.end), at);
        }
    }
});

test('the address index answers what one sorted array answers, across splits and emptied'
    + ' runs', ()=>{
    const index = createAddressIndex();
    /** @type {{ address: number }[]} */
    const model = [];
    let seed = 0x2f6e2b1;
    const next = ()=>{
        seed = (seed * 1103515245 + 12345) >>> 0;
        return seed;
    };
    /** @param {number} address */
    const modelAtOrBefore = address=>{
        let found;
        for (const block of model)
        {
            if (block.address <= address)
            {
                found = block;
            }
        }
        return found;
    };
    for (let step = 0; step < 20000; step++)
    {
        const address = (next() % 4000) * 8;
        const present = model.findIndex(block=>block.address === address);
        if (present < 0 && next() % 3 !== 0)
        {
            const block = /** @type {any} */ ({ address });
            index.insert(block);
            model.splice(model.findIndex(one=>one.address > address) >>> 0, 0, block);
        }
        else if (present >= 0)
        {
            index.remove(address);
            model.splice(present, 1);
        }
        const probe = (next() % 4100) * 8 - 64;
        assert.equal(index.atOrBefore(probe), modelAtOrBefore(probe), `step ${step} at ${probe}`);
        if (step % 500 === 0)
        {
            const above = [];
            for (let one = index.above(probe); one; one = index.next())
            {
                above.push(one);
            }
            assert.deepEqual(above, model.filter(block=>block.address > probe),
                `step ${step} above ${probe}`);
        }
    }
});

test('MEM_RESERVE with MEM_COMMIT at an address commits from the base it answers', ()=>{
    const { fns, host } = recording();
    const wanted = 3 * GRANULARITY + 0x8000;
    assert.equal(fns.VirtualAlloc.handler([wanted, 0x400, MEM_RESERVE | MEM_COMMIT, 0x40]),
        3 * GRANULARITY, 'the granule the address is in');
    const buffer = fns.VirtualAlloc.handler([0, PAGE_SIZE, MEM_RESERVE | MEM_COMMIT, 0x04]);
    assert.notEqual(buffer, 0);
    assert.equal(fns.VirtualQuery.handler([3 * GRANULARITY, buffer, MBI.SIZE]), MBI.SIZE);
    const view = new DataView(host.bytes.buffer);
    assert.equal(view.getUint32(buffer + MBI.State, true), MEM_COMMIT,
        'the base itself is committed, where the program writes first');
    assert.equal(view.getUint32(buffer + MBI.RegionSize, true), 0x9000,
        'through the page the last byte asked for');
});

test('GlobalMemoryStatus answers a commit limit past memory, as a machine that pages does', ()=>{
    // A program refuses one whose limit is no more than its memory: paging off.
    const { host, fns } = setup();
    const view = new DataView(host.bytes.buffer);
    const at = 0x100;
    fns.GlobalMemoryStatus.handler([at]);
    assert.ok(view.getUint32(at + 16, true) > view.getUint32(at + 8, true),
        'dwTotalPageFile past dwTotalPhys');
    assert.ok(view.getUint32(at + 20, true) > view.getUint32(at + 12, true),
        'and what is free of it past free memory');
});

test('QueryWorkingSetEx: a committed page is resident with its protection, an image\'s shared',
    ()=>{
        const host = regionHost([
            { base: 0x10000, size: 0x1000 },
            { base: 0x20000, size: 0x1000, kind: 'image' },
        ]);
        const fns = createHeapFunctions(host);
        const at = host.arena.base;
        const view = new DataView(host.bytes.buffer);
        [0x10010, 0x20020, 0x30000].forEach((address, index)=>{
            view.setUint32(at + index * 8, address, true);
            view.setUint32(at + index * 8 + 4, 0xffffffff, true);
        });
        assert.equal(fns.K32QueryWorkingSetEx.handler([0xffffffff, at, 24]), 1);
        assert.equal(view.getUint32(at + 4, true), 1 | 0x40 << 4, 'valid, read-write-execute');
        assert.equal(view.getUint32(at + 12, true), 1 | 1 << 1 | 0x40 << 4 | 1 << 15,
            'an image\'s page is shared');
        assert.equal(view.getUint32(at + 20, true), 0, 'a reserved gap is not valid');
        assert.equal(view.getUint32(at, true), 0x10010, 'the address is left as it was');
        assert.equal(fns.K32QueryWorkingSetEx.handler([0xffffffff, at, 4]), 0);
        assert.equal(fns.K32QueryWorkingSetEx.handler([0x44, at, 24]), 0);

        assert.equal(fns.DiscardVirtualMemory.handler([0x10000, 0x1000]), 0);
        assert.equal(fns.DiscardVirtualMemory.handler([0x30000, 0x1000]), 87);
    });

test('a range kept from the program is no block of its, and the mark of what was handed out'
    + ' stays below it', ()=>{
    const allocator = createHeapAllocator({ base: 0x100000, size: 0x400000 });
    assert.equal(allocator.allocateAt(0x300000, 0x100000,
        { owner: 'engine', reserving: true, held: true }), true);
    assert.equal(allocator.handedTo(), 0x100000, 'nothing of the program\'s is written there');
    const first = allocator.allocate(0x1000);
    assert.equal(allocator.handedTo(), first + 0x1000);
    assert.equal(allocator.allocateAt(0x300000, 0x1000), false, 'and it is never handed out');
});

test('the allocator keeps its free total as blocks come and go', ()=>{
    const allocator = createHeapAllocator(ARENA);
    /** @type {number[]} */
    const held = [];
    let seed = 7;
    const next = ()=>(seed = seed * 1103515245 + 12345 >>> 0);
    for (let step = 0; step < 2000; step++)
    {
        if (held.length > 0 && next() % 3 === 0)
        {
            allocator.free(held.splice(next() % held.length, 1)[0]);
        }
        else
        {
            const address = allocator.allocate(1 + next() % 0x3000);
            if (address)
            {
                held.push(address);
            }
        }
        assert.equal(allocator.freeTotal(), allocator.diagnostics().free);
    }
});

/**
 * A host over a memory a gone process left written all through its arena
 * (`dirtyTo`), with the allocator cleaning as `clean` lets it.
 *
 * @param {{ base: number, size: number }} arena @param {() => boolean} [can]
 */
function inheritedHost(arena, can = ()=>true){
    const host = fakeHost(arena);
    host.bytes.fill(0xee, arena.base);
    /** @type {[number, number][]} */
    const cleaned = [];
    const allocator = createHeapAllocator({ ...arena, dirtyTo: arena.base + arena.size,
        clean: (/** @type {number} */ address, /** @type {number} */ length)=>{
            if (!can())
            {
                return false;
            }
            cleaned.push([address, length]);
            host.bytes.fill(0, address, address + length);
            return true;
        } });
    return { host: { ...host, allocator }, allocator, cleaned };
}

test('in a gone process\'s memory a block reads what it reads in a new one: cleaned as it is'
    + ' placed, padding an alignment skipped too, and nothing it was not handed', ()=>{
    const { host, allocator, cleaned } = inheritedHost(RESERVING_ARENA);
    const first = allocator.allocate(100);
    assert.equal(allocator.block(first)?.fresh, true, 'zero, as fresh arena is');
    assert.deepEqual(cleaned, [[first, 104]], 'only the block itself');
    assert.ok(host.bytes.subarray(first, first + 104).every(byte=>byte === 0));
    assert.equal(host.bytes[first + 104], 0xee, 'what lies past it left as it was');
    // A block aligned past the end leaves padding behind it, under the handed mark:
    // never handed out here, it still holds the gone process's bytes.
    const aligned = allocator.allocate(64, { alignment: 0x1000 });
    assert.ok(aligned > first + 104);
    const padded = allocator.allocate(64);
    assert.ok(padded < aligned, 'placed in the padding');
    assert.ok(host.bytes.subarray(padded, padded + 64).every(byte=>byte === 0),
        'cleaned there too, though the arena was handed out past it');
    assert.equal(allocator.dirtyTo(), RESERVING_ARENA.base + RESERVING_ARENA.size);
    // Freed and placed again: its own bytes now, recycled as any block's are.
    host.bytes.fill(0x11, first, first + 104);
    allocator.free(first);
    const again = allocator.allocate(100);
    assert.equal(again, first);
    assert.equal(allocator.block(again)?.fresh, false);
    assert.equal(host.bytes[again], 0x11, 'not cleaned again: this process wrote it');
});

test('a block placed before the memory can be written is not fresh, and is cleaned once it'
    + ' can be', ()=>{
    let can = false;
    const { allocator, cleaned } = inheritedHost(RESERVING_ARENA, ()=>can);
    const early = allocator.allocate(100);
    assert.equal(allocator.block(early)?.fresh, false, 'whoever promises zeroes zeroes it');
    assert.deepEqual(cleaned, []);
    allocator.free(early);
    can = true;
    const later = allocator.allocate(100);
    assert.equal(later, early);
    assert.deepEqual(cleaned, [[early, 104]], 'still the gone process\'s bytes: cleaned now');
});

test('in a gone process\'s memory a reservation is zeroed as it is committed, page by page,'
    + ' and not at once', ()=>{
    const { host } = inheritedHost(RESERVING_ARENA);
    const fns = createHeapFunctions(host);
    const before = host.filled();
    const reserved = fns.VirtualAlloc.handler([0, 2 * GRANULARITY, MEM_RESERVE, 0x04]);
    assert.notEqual(reserved, 0);
    assert.equal(host.filled(), before, 'the reservation itself zeroes nothing');
    const page = fns.VirtualAlloc.handler([reserved + PAGE_SIZE, PAGE_SIZE, MEM_COMMIT, 0x04]);
    assert.equal(page, reserved + PAGE_SIZE);
    assert.ok(host.bytes.subarray(page, page + PAGE_SIZE).every(byte=>byte === 0),
        'the page committed reads zero');
    assert.equal(host.bytes[reserved], 0xee, 'a page not committed is not zeroed');
    assert.equal(host.filled() - before, PAGE_SIZE, 'one page written');
    const whole = fns.VirtualAlloc.handler([0, GRANULARITY, MEM_COMMIT | MEM_RESERVE, 0x04]);
    assert.ok(host.bytes.subarray(whole, whole + GRANULARITY).every(byte=>byte === 0),
        'committed with its reservation: zero at once');
});

test('a heap made with a maximum is fixed: no block reaches the threshold, nor the whole past it',
    ()=>{
        // HeapAlloc's documented limit for a heap that does not grow, and the
        // maximum itself less the heap's own records (kernel32's heap test).
        /** @type {number[]} */
        const errors = [];
        const host = { ...fakeHost({ base: 0x10000, size: 0x400000 }),
            setLastError: (/** @type {number} */ code)=>errors.push(code) };
        const fns = createHeapFunctions(host);
        const small = fns.HeapCreate.handler([0, 0x20000, 0x20000]);
        assert.equal(small & 0xffff, 0, 'aligned as every heap is');
        const first = fns.HeapAlloc.handler([small, 0, 0x20000 - 0x700]);
        assert.notEqual(first, 0);
        assert.equal(fns.HeapAlloc.handler([small, 0, 0x100]), 0, 'and nothing past its maximum');
        assert.equal(errors.at(-1), 8);
        assert.equal(fns.HeapFree.handler([small, 0, first]), 1);
        assert.equal(fns.HeapAlloc.handler([small, 0, 0x20000 - 0x400]), 0,
            'its records take a part');

        const large = fns.HeapCreate.handler([0, 0x100000, 0x100000]);
        assert.equal(fns.HeapAlloc.handler([large, 0, 0x80000]), 0, 'a block past the threshold');
        const block = fns.HeapAlloc.handler([large, 0, 0x20000]);
        assert.notEqual(fns.HeapReAlloc.handler([large, 0, block, 0x40000]), 0,
            'growing within it');
        assert.equal(fns.HeapDestroy.handler([large]), 1);
        const growable = fns.HeapCreate.handler([0, 0, 0]);
        assert.notEqual(fns.HeapAlloc.handler([growable, 0, 0x80000]), 0,
            'a growable heap has no such limit');
    });

test('a placeholder is replaced by exactly its span, split, joined and given back', ()=>{
    const { fns, query } = arenaQuery();
    const PLACEHOLDER = MEM_RESERVE | 0x40000;
    const REPLACE = MEM_RESERVE | MEM_COMMIT | 0x4000;
    const PRESERVE = MEM_RELEASE | 0x2;
    const COALESCE = MEM_RELEASE | 0x1;
    const alloc2 = (/** @type {number} */ at, /** @type {number} */ size,
        /** @type {number} */ type, /** @type {number} */ protect)=>
        fns.VirtualAlloc2.handler([0, at, size, type, protect, 0, 0]);

    assert.equal(alloc2(0, GRANULARITY, PLACEHOLDER, 0x04), 0, 'a placeholder is PAGE_NOACCESS');
    const base = alloc2(0, GRANULARITY, PLACEHOLDER, PAGE_NOACCESS);
    assert.notEqual(base, 0);
    assert.deepEqual(query(base), { base, allocationBase: base, size: GRANULARITY,
        state: MEM_RESERVE, protect: 0 });
    assert.equal(fns.VirtualAlloc.handler([base, PAGE_SIZE, MEM_COMMIT, 0x04]), 0,
        'nothing is committed in a placeholder');
    assert.equal(fns.VirtualAlloc.handler([0, GRANULARITY, PLACEHOLDER, PAGE_NOACCESS]), 0,
        'VirtualAlloc knows no placeholders');

    // Split at pages into three, the middle replaced and given back.
    assert.equal(fns.VirtualFree.handler([base + 0x4000, 0x4000, PRESERVE]), 1);
    assert.equal(query(base).size, 0x4000);
    assert.equal(query(base + 0x8000).allocationBase, base + 0x8000);
    assert.equal(alloc2(base + 0x4000, 0x2000, REPLACE, 0x04), 0, 'not its whole span');
    assert.equal(alloc2(base + 0x4000, 0x4000, REPLACE, 0x04), base + 0x4000);
    assert.equal(query(base + 0x4000).state, MEM_COMMIT);
    assert.equal(fns.VirtualFree.handler([base + 0x4000, 0, PRESERVE]), 1, 'back to a placeholder');
    assert.equal(query(base + 0x4000).state, MEM_RESERVE);

    assert.equal(fns.VirtualFree.handler([base, 0x8000, COALESCE]), 1);
    assert.equal(query(base).size, 0x8000, 'two joined');
    assert.equal(fns.VirtualFree.handler([base, GRANULARITY, COALESCE]), 1);
    assert.equal(query(base).size, GRANULARITY, 'and the third');
    assert.equal(fns.VirtualFree.handler([base, 0, MEM_RELEASE]), 1);
    assert.equal(query(base).state, MEM_FREE);

    const plain = fns.VirtualAlloc.handler([0, GRANULARITY, MEM_RESERVE, PAGE_NOACCESS]);
    assert.equal(fns.VirtualFree.handler([plain, 0, PRESERVE]), 0,
        'only an allocation that replaced a placeholder goes back to one');
});

test('of the large spans the lowest is handed out first, whatever their sizes', ()=>{
    // A heap past 2 GiB split by the shared page: 1.8 GiB below it, 1 GiB above
    // (a 32-bit Windows started with /3GB), the smaller span a class below.
    const base = 0x0c000000;
    const shared = 0x7ffe0000;
    const allocator = createHeapAllocator({ base, size: 0xbfff0000 - base });
    assert.ok(allocator.allocateAt(shared, 0x20000), 'the shared page held out');
    const small = allocator.allocate(0x100);
    const large = allocator.allocate(64 << 20);
    assert.ok(small < shared && large < shared,
        `blocks from the bottom while the span below has room: 0x${small.toString(16)},`
        + ` 0x${large.toString(16)}`);
});

test('GlobalMemoryStatusEx answers the bottle RAM as ullTotalPhys', ()=>{
    const host = { ...fakeHost(ARENA), physicalMemory: 512 * 1024 * 1024 };
    const fns = createHeapFunctions(host);
    const view = new DataView(host.bytes.buffer);
    view.setUint32(0x100, 64, true);
    assert.equal(fns.GlobalMemoryStatusEx.handler([0x100]), 1);
    assert.equal(view.getBigUint64(0x108, true), 512n * 1024n * 1024n);
});

for (const width of /** @type {const} */ ([4, 8]))
{
    test(`memory reports write native fields in place at width ${width}`, ()=>{
        const host = fakeHost(ARENA, undefined, width);
        const fns = createHeapFunctions({ ...host, pointerSize: width,
            physicalMemory: 0x80000000 });
        const at = 0xfff;
        const view = new DataView(host.bytes.buffer);
        host.onWrite((_, bytes)=>assert.ok(bytes <= 8, 'no staged structure'));
        const status = 8 + width * 6;
        host.dirty(at, 128);
        fns.GlobalMemoryStatus.handler([at]);
        assert.equal(host.guest.u32(at), status);
        assert.equal(host.guest.ptr(at + 8 + 2 * width),
            width === 4 ? 0xffffffff : 0x180000000);
        assert.equal(host.guest.u8(at + status), 0xaa);
        view.setUint32(at, 64, true);
        assert.equal(fns.GlobalMemoryStatusEx.handler([at]), 1);
        assert.equal(host.guest.u64(at + 24), 0x180000000n);
        assert.equal(host.guest.u64(at + 56), 0n);
        assert.equal(host.guest.u8(at + 64), 0xaa);

        const counters = 8 + width * 8;
        host.dirty(at, 128);
        const query = fns.K32GetProcessMemoryInfo.handler;
        assert.equal(query([-1, at, counters - 1]), 0);
        assert.equal(host.guest.u8(at), 0xaa);
        assert.equal(query([-1, at, counters]), 1);
        assert.equal(host.guest.u32(at), counters);
        assert.equal(host.guest.u32(at + 4), 0);
        assert.equal(host.guest.ptr(at + 8 + width * 5), 0);
        assert.equal(host.guest.u8(at + counters), 0xaa);
        assert.equal(query([-1, at, counters + width]), 1);
        assert.equal(host.guest.ptr(at + counters), host.guest.ptr(at + 8 + width));
        assert.equal(host.guest.u8(at + counters + width), 0xaa);

        const perf = width === 8 ? 104 : 56;
        host.dirty(at, 128);
        assert.equal(fns.K32GetPerformanceInfo.handler([at, perf]), 1);
        assert.equal(host.guest.u32(at), perf);
        assert.equal(host.guest.ptr(at + 10 * width), 4096);
        assert.equal(host.guest.ptr(at + 6 * width), 0);
        assert.equal(host.guest.u32(at + 11 * width + 8), 1);
        if (width === 8)
        {
            assert.equal(host.guest.u32(at + 4), 0);
            assert.equal(host.guest.u32(at + 100), 0);
        }
        assert.equal(host.guest.u8(at + perf), 0xaa);
    });
}

test('a refused report destination leaves even its first field intact', ()=>{
    const host = fakeHost();
    const at = 0xfff;
    const fns = createHeapFunctions({
        ...host,
        assertWrite(address, length){
            assert.equal(address, at);
            assert.equal(length, 64);
            throw new RangeError('missing final page');
        },
    });
    host.dirty(at, 64);
    host.guest.set32(at, 64);
    const before = host.written();
    assert.throws(()=>fns.GlobalMemoryStatusEx.handler([at]), /missing final page/);
    assert.equal(host.written(), before);
});

for (const width of /** @type {const} */ ([4, 8]))
{
    test(`heap lists and entries use native fields at width ${width}`, ()=>{
        const host = fakeHost(ARENA, undefined, width);
        const fns = createHeapFunctions({ ...host, pointerSize: width });
        const at = 0xfff;
        const main = fns.GetProcessHeap.handler();
        const heap = fns.HeapCreate.handler([0, 0, 0]);
        const block = fns.HeapAlloc.handler([heap, 0, 35]);
        host.dirty(at, 64);
        host.onWrite((_, bytes)=>assert.ok(bytes <= 8, 'no staged list or entry'));
        const list = fns.GetProcessHeaps.handler;
        assert.equal(list([0, 0]), 2);
        assert.equal(list([1, at]), 2);
        assert.equal(host.guest.u8(at), 0xaa);
        assert.equal(list([2, at]), 2);
        assert.equal(host.guest.ptr(at), main);
        assert.equal(host.guest.ptr(at + width), heap);
        assert.equal(host.guest.u8(at + 2 * width), 0xaa);

        const walk = fns.HeapWalk.handler;
        const union = at + width + 8;
        const end = union + 8 + 2 * width;
        host.guest.setPtr(at, 0);
        assert.equal(walk([heap, at]), 1);
        assert.equal(host.guest.ptr(at), heap);
        assert.equal(host.guest.u8(at + width + 5), 0);
        assert.equal(host.guest.u16(at + width + 6), 1);
        assert.equal(host.guest.ptr(union + 8), block);
        assert.equal(host.guest.ptr(union + 8 + width), block + 35);
        assert.equal(host.guest.u8(end), 0xaa);
        assert.equal(walk([heap, at]), 1);
        assert.equal(host.guest.ptr(at), block);
        assert.equal(host.guest.u32(at + width), 35);
        assert.equal(host.guest.u8(at + width + 4), width === 8 ? 21 : 13);
        assert.equal(host.guest.u16(at + width + 6), 4);
        assert.ok(host.bytes.subarray(union, end).every(byte=>byte === 0));
        assert.equal(host.guest.u8(end), 0xaa);
        assert.equal(walk([heap, at]), 0);
    });

    test(`fixed heap allocation and summary skip address lists at width ${width}`, ()=>{
        const host = fakeHost(RESERVING_ARENA, undefined, width);
        const allocator = createHeapAllocator(host.arena);
        allocator.owned = ()=>assert.fail('unexpected address list');
        const fns = createHeapFunctions({ ...host, pointerSize: width, allocator });
        const heap = fns.HeapCreate.handler([0, 0, 0x10000]);
        assert.notEqual(fns.HeapAlloc.handler([heap, 0, 35]), 0);
        const at = 0x100;
        host.dirty(at, 48);
        host.guest.set32(at, 5 * width);
        assert.equal(fns.HeapSummary.handler([heap, 0, at]), 1);
        assert.equal(host.guest.ptr(at + width), 35);
        assert.equal(host.guest.ptr(at + 4 * width), 0);
        assert.equal(host.guest.u8(at + 5 * width), 0xaa);
    });
}

test('a wide working set query keeps both halves of each address and attribute', ()=>{
    const base = 0x140000000;
    const host = fakeHost(ARENA, undefined, 8);
    const fns = createHeapFunctions({
        ...host, pointerSize: 8, mappedTop: ()=>base + PAGE_SIZE,
        regionAt: address=>address === base ? { base, size: PAGE_SIZE } : null,
    });
    const at = 0x101;
    host.dirty(at, 40);
    host.guest.setPtr(at, base);
    host.guest.setPtr(at + 16, base + 0x20000);
    const query = fns.K32QueryWorkingSetEx.handler;
    assert.equal(query([-1, at, 8]), 0);
    assert.equal(query([-1, at, 32]), 1);
    assert.equal(host.guest.ptr(at), base);
    assert.equal(host.guest.ptr(at + 8), 1 | 0x40 << 4);
    assert.equal(host.guest.ptr(at + 16), base + 0x20000);
    assert.equal(host.guest.ptr(at + 24), 0);
    assert.equal(host.guest.u8(at + 32), 0xaa);
});

test('VirtualQuery writes exactly one native record including wide padding', ()=>{
    for (const width of /** @type {const} */ ([4, 8]))
    {
        const host = fakeHost(ARENA, undefined, width);
        const size = width === 4 ? 28 : 48;
        const at = 0xfff;
        const fns = createHeapFunctions({ ...host, pointerSize: width });
        host.dirty(at, 64);
        host.onWrite((_, bytes)=>assert.ok(bytes <= 8, 'no staged MEMORY_BASIC_INFORMATION'));
        assert.equal(fns.VirtualQuery.handler([0, at, size]), size);
        assert.equal(host.guest.ptr(at), 0);
        assert.equal(host.guest.u8(at + size), 0xaa);
        if (width === 8)
        {
            assert.equal(host.guest.u32(at + 20), 0);
            assert.equal(host.guest.u32(at + 44), 0);
        }
    }
});

test('VirtualQuery reads live image headers without taking a snapshot', ()=>{
    const base = 0x400000;
    const host = regionHost([{ base, size: 0x5000, kind: 'image' }]);
    const headers = imageHeaders(0x5000, [[0x1000, 0x4000, 0x60000020]]);
    host.bytes.set(headers, base);
    const guest = { ...host.guest, snapshot: ()=>assert.fail('copied headers') };
    const fns = createHeapFunctions({ ...host, guest });
    const query = fns.VirtualQuery.handler;
    const out = host.arena.base;
    assert.equal(query([base + 0x1111, out, MBI.SIZE]), MBI.SIZE);
    assert.equal(guest.u32(out + MBI.Protect), 0x20);
    assert.equal(guest.u32(out + MBI.RegionSize), 0x4000);
    guest.set32(base + 0x40 + 24 + 0xe0 + 36, 0x40000000);
    assert.equal(query([base, out, MBI.SIZE]), MBI.SIZE);
    assert.equal(guest.u32(out + MBI.Protect), 2);
    assert.equal(guest.u32(out + MBI.RegionSize), 0x5000);
});

test('a completed stream releases spare frames without changing ordinary reallocations', ()=>{
    const frame = 65536;
    const returned = /** @type {number[][]} */ ([]);
    const heap = createHeapAllocator({ base: frame, size: 32 * frame,
        unback: (from, to)=>returned.push([from, to]) });
    const first = heap.allocate(16 * frame);
    const next = heap.allocate(8 * frame);
    assert.ok(heap.resize(first, 9 * frame));
    assert.equal(heap.block(first)?.capacity, 16 * frame);
    assert.ok(heap.resize(first, 9 * frame, true));
    assert.equal(heap.block(first)?.capacity, 9 * frame);
    assert.deepEqual(returned, [[first + 9 * frame, next]]);
    assert.equal(heap.allocate(7 * frame), first + 9 * frame);
    assert.equal(heap.block(next)?.size, 8 * frame);
});

test('memory reports saturate narrow sizes and keep full totals in wide fields', ()=>{
    const total = 0x2_00001234;
    for (const width of /** @type {const} */ ([4, 8]))
    {
        const host = fakeHost(ARENA, undefined, width);
        const fns = createHeapFunctions({ ...host, pointerSize: width, physicalMemory: total });
        const at = 0x100;
        fns.GlobalMemoryStatus.handler([at]);
        const limit = width === 4 ? 0xffffffff : Infinity;
        assert.equal(host.guest.ptr(at + 8), Math.min(total, limit));
        assert.equal(host.guest.ptr(at + 8 + 2 * width), Math.min(3 * total, limit));
        assert.equal(host.guest.ptr(at + 8 + 4 * width), Math.min(total, limit));
        host.guest.set32(at, 64);
        assert.equal(fns.GlobalMemoryStatusEx.handler([at]), 1);
        assert.equal(host.guest.u64(at + 8), BigInt(total));
        assert.equal(host.guest.u64(at + 24), 3n * BigInt(total));
    }
});

test('heap and reservation churn name the caller of each backing change', ()=>{
    /** @type {Set<string | undefined>} */
    const mapped = new Set();
    /** @type {(string | undefined)[]} */
    const freed = [];
    /** @param {number} _from @param {number} _to @param {string} [kind] */
    const back = (_from, _to, kind)=>{
        mapped.add(kind);
        return true;
    };
    /** @param {number} _from @param {number} _to @param {string} [kind] */
    const unback = (_from, _to, kind)=>freed.push(kind);
    const allocator = createHeapAllocator({ ...RESERVING_ARENA, back, unback });
    const fns = createHeapFunctions({ ...fakeHost(RESERVING_ARENA), allocator, back, unback });
    const heap = fns.GetProcessHeap.handler();
    const block = fns.HeapAlloc.handler([heap, 0, GRANULARITY]);
    assert.equal(fns.HeapFree.handler([heap, 0, block]), 1);
    const at = fns.VirtualAlloc.handler([0, GRANULARITY * 2, MEM_RESERVE | MEM_COMMIT, 4]);
    assert.ok(at);
    assert.equal(fns.VirtualAlloc.handler([at, GRANULARITY, MEM_RESET, 4]), at);
    assert.equal(fns.VirtualFree.handler([at, GRANULARITY, MEM_DECOMMIT]), 1);
    assert.equal(fns.VirtualFree.handler([at, 0, MEM_RELEASE]), 1);
    assert.deepEqual([...mapped], ['heap', 'virtual']);
    assert.deepEqual(freed, ['heap', 'decommit', 'virtual']);
});

test('HeapCompact and HeapDestroy give back the frames kept for a heap', ()=>{
    const { allocator } = framesMachine();
    const fns = createHeapFunctions({ ...fakeHost({ base: GRANULARITY, size: 256 * GRANULARITY }),
        allocator });
    const process = fns.GetProcessHeap.handler();
    const churn = (/** @type {number} */ heap)=>{
        fns.HeapAlloc.handler([heap, 0, 0x100]);
        fns.HeapFree.handler([heap, 0, fns.HeapAlloc.handler([heap, 0, 3 * GRANULARITY])]);
        assert.ok(allocator.diagnostics().keptFrames > 0);
    };
    churn(process);
    fns.HeapCompact.handler([process, 0]);
    assert.equal(allocator.diagnostics().keptFrames, 0, 'HeapCompact');
    const heap = fns.HeapCreate.handler([0, 0, 0]);
    churn(heap);
    assert.equal(fns.HeapDestroy.handler([heap]), 1);
    assert.equal(allocator.diagnostics().keptFrames, 0, 'HeapDestroy');
});

// A block of frames of its own is a VirtualAlloc's on Windows and reads zero: placed on frames
// a heap kept, it has them zeroed, not mapped again; neighbours go back in one call.
test('a heap\'s block of frames of its own zeroes the kept frames it takes, and kept frames go'
    + ' back a run at a time', ()=>{
    const memory = new Uint8Array(66 * GRANULARITY);
    /** @type {[number, number][]} */
    const cleaned = [];
    const { allocator, by, order } = framesMachine({
        clean: (/** @type {number} */ address, /** @type {number} */ length)=>{
            cleaned.push([address, length]);
            memory.fill(0, address, address + length);
            return true;
        } });
    const heap = 0x10000;
    const first = allocator.allocate(0x7f000, { owner: heap });
    memory.fill(0xa5, first, first + 0x7f000);
    allocator.free(first);
    assert.deepEqual(by['heap large'], [8, 0], 'its frames kept');
    const second = allocator.allocate(0x7f000, { owner: heap });
    assert.equal(second, first);
    assert.deepEqual(by['heap large'], [8, 0], 'nothing mapped again');
    assert.equal(cleaned.length, 8);
    assert.ok(memory.subarray(second, second + 0x7f000).every(byte=>byte === 0), 'reads zero');
    // A small block zeroes the kept frame it takes too.
    allocator.free(second);
    cleaned.length = 0;
    const small = allocator.allocate(0x100, { owner: heap });
    assert.deepEqual(cleaned, [[small - small % GRANULARITY, GRANULARITY]]);
    order.length = 0;
    allocator.giveBackKept();
    assert.deepEqual(order, new Array(7).fill('unmap heap'), 'seven frames');
    const calls = /** @type {[number, number][]} */ ([]);
    const runs = framesMachine({ unback: (/** @type {number} */ from,
        /** @type {number} */ to)=>calls.push([from, to]) });
    runs.allocator.free(runs.allocator.allocate(0x7f000, { owner: GUEST_HEAP }));
    assert.deepEqual(calls, [], 'kept');
    runs.allocator.giveBackKept();
    assert.deepEqual(calls, [[GRANULARITY, 9 * GRANULARITY]], 'the guest heap\'s too, in one call');
});

test('a block asked for lowest has the lowest hole it fits, the newest any other', ()=>{
    const allocator = createHeapAllocator({ base: 0x100000, size: 0x1000000 });
    const ask = { alignment: 0x10000, lowest: true };
    const [low, , high] = [0, 1, 2, 3].map(()=>allocator.allocate(0x40000));
    allocator.free(low);
    allocator.free(high);
    assert.equal(allocator.allocate(0x40000, ask), low);
    assert.equal(allocator.allocate(0x40000, ask), high, 'then the next');
    allocator.free(high);
    assert.ok(allocator.allocate(0x50000, ask) > high, 'a hole too small is passed over');
    assert.equal(allocator.allocate(0x2000000, ask), 0, 'none');
});

test('a 32-bit process\'s whole blocks lie as any others, side by side', ()=>{
    const allocator = createHeapAllocator({ base: 0x100000, size: 0x100000 });
    assert.deepEqual([1, 2, 3].map(()=>allocator.allocate(0x12000, { whole: true })),
        [0x100000, 0x112000, 0x124000]);
});

test('a 64-bit process\'s whole block crosses no frame\'s edge or is backed in one call', ()=>{
    const FRAME = 0x10000;
    let state = 7;
    /** @param {number} most */
    const roll = most=>{
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return Math.floor(state / 0x1_0000_0000 * most);
    };
    /** What is backed, and by how many calls each: a call is one run of the memory. */
    /** @type {Map<number, number>} */
    const backed = new Map();
    let call = 0;
    const allocator = createHeapAllocator({ base: 0x100000, size: 0x4000000, alignment: 16,
        back: (from, to)=>{
            call++;
            for (let frame = Math.floor(from / FRAME); frame * FRAME < to; frame++)
            {
                backed.set(frame, backed.get(frame) ?? call);
            }
            return true;
        },
        unback: (from, to)=>{
            for (let frame = Math.floor(from / FRAME); frame * FRAME < to; frame++)
            {
                backed.delete(frame);
            }
        } });
    /** @type {number[]} */
    const live = [];
    for (let turn = 0; turn < 2000; turn++)
    {
        if (live.length > 40 || (live.length > 0 && roll(3) === 0))
        {
            allocator.free(live.splice(roll(live.length), 1)[0]);
            continue;
        }
        const whole = roll(2) === 0;
        const bytes = 1 + roll(roll(2) === 0 ? 5000 : 0x60000);
        const at = allocator.allocate(bytes, { whole });
        assert.notEqual(at, 0, `turn ${turn}`);
        live.push(at);
        if (whole)
        {
            const runs = new Set();
            for (let frame = Math.floor(at / FRAME); frame * FRAME < at + bytes; frame++)
            {
                runs.add(backed.get(frame));
            }
            assert.equal(runs.size, 1, `turn ${turn}: ${bytes} bytes at ${at.toString(16)}`);
        }
    }
});

test('an arena about to refuse a block asks for those on their way back, while any comes', ()=>{
    /** @type {number[]} */
    const leaving = [];
    let asked = 0;
    /** @type {ReturnType<typeof createHeapAllocator>} */
    const allocator = createHeapAllocator({ base: 0x10000, size: 0x10000, returning: ()=>{
        asked++;
        const at = leaving.shift();
        if (at !== undefined)
        {
            allocator.free(at);
        }
        return at !== undefined;
    } });
    const blocks = [1, 2, 3, 4].map(()=>allocator.allocate(0x3000));
    assert.ok(blocks.every(at=>at !== 0));
    assert.equal(asked, 0, 'nothing is waited for while there is room');
    leaving.push(blocks[0], blocks[1]);
    assert.notEqual(allocator.allocate(0x6000), 0, 'both had to come');
    assert.equal(asked, 2);
    assert.equal(allocator.diagnostics().refused.count, 0, 'and nothing was refused');
    assert.equal(allocator.allocate(0x8000), 0);
    assert.deepEqual([asked, allocator.diagnostics().refused.count], [3, 1]);
    assert.equal(allocator.allocate(0x20000), 0, 'larger than the arena');
    assert.equal(asked, 3, 'which nothing that comes back would cure');
});

test('a heap that gives and takes blocks round and round makes no garbage of them', async()=>{
    // A load: thousands of blocks live, the oldest of a ring given back for a new one of another
    // size, so spans are split and joined at every call.
    const { fns } = setup({ base: 0x100000, size: 0x8000000 });
    const heap = fns.GetProcessHeap.handler();
    const sizes = Array.from({ length: 1021 }, (_, at)=>1100 + at * 7919 % 30000);
    const ring = Array.from({ length: 2000 }, (_, at)=>
        fns.HeapAlloc.handler([heap, 0, sizes[at % sizes.length]]));
    assert.ok(ring.every(address=>address !== 0));
    const taken = [heap, 0, 0];
    const given = [heap, 0, 0];
    let turn = 0;
    const round = ()=>{
        const at = turn * 7 % ring.length;
        given[2] = ring[at];
        fns.HeapFree.handler(given);
        taken[2] = sizes[turn++ % sizes.length];
        ring[at] = fns.HeapAlloc.handler(taken);
    };
    // Compiled first: the lists a handler's arguments are taken apart by are gone then.
    for (let warm = 0; warm < 100_000; warm++)
    {
        round();
    }
    const made = await bytesPerCall(round);
    assert.ok(made < 40, `${made} bytes a block given back and one taken`);
});
