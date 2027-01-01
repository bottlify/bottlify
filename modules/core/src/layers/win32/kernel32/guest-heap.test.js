/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The heap's small blocks: the guest's routines run on cork's test machine
 * over the same memory the host's half reads and writes, each call either
 * answered in the guest or handed to its trap -- a stub here that marks the
 * hand-over, after which the test answers it as the host would. Each test
 * runs twice: the i386 routines, and their x86-64 (`guest-heap-long.js`) on
 * cork's long-mode machine, called as the x64 convention calls, whose trap
 * stub keeps the four argument registers to be held to the call's.
 */

import { test } from 'node:test';
import { bytesPerCall } from '../../../../../../tools/fixtures/allocation.mjs';
import assert from 'node:assert/strict';
import { CACHE, CONTROL, GUEST_HEAP, HEAP_MAGIC, RECORD, SLAB, SMALL_LIMIT }
    from './guest-heap.js';
import { HEAP_REALLOC_IN_PLACE_ONLY, HEAP_ZERO_MEMORY, both, heapMemory, heapsOver, world64 }
    from '../../../../../../tools/fixtures/guest-heap-world.mjs';

both('a block allocated in the guest is sized, resized in place and freed in the guest,'
    + ' once the host has filled the cache', w=>{
    const first = w.call('HeapAlloc', [w.heap, 0, 24]);
    assert.equal(first.handed, true, 'the cache starts empty: the host fills it');
    const block = w.allocator.allocate(24, { owner: w.heap });
    assert.ok(block !== 0);
    const second = w.call('HeapAlloc', [w.heap, 0, 20]);
    assert.equal(second.handed, false, 'then the guest takes one');
    assert.equal(second.eax % 8, 0);
    assert.notEqual(second.eax, block);
    assert.deepEqual(w.call('HeapSize', [w.heap, 0, second.eax]), { eax: 20, handed: false });
    assert.deepEqual(w.call('HeapSize', [w.heap, 0, block]), { eax: 24, handed: false });
    assert.equal(w.allocator.block(second.eax)?.size, 20, 'the host sees its size');
    assert.equal(w.allocator.block(second.eax)?.owner, w.heap);
    // Grown within its cell and shrunk: in place.
    assert.deepEqual(w.call('HeapReAlloc', [w.heap, 0, second.eax, 24]),
        { eax: second.eax, handed: false });
    assert.deepEqual(w.call('HeapSize', [w.heap, 0, second.eax]), { eax: 24, handed: false });
    assert.deepEqual(w.call('HeapReAlloc', [w.heap, HEAP_REALLOC_IN_PLACE_ONLY, second.eax, 3]),
        { eax: second.eax, handed: false });
    assert.equal(w.allocator.block(second.eax)?.size, 3);
    // Past its cell (24 bytes, 32 where cells are aligned to 16): the host's, which moves it.
    assert.equal(w.call('HeapReAlloc', [w.heap, 0, second.eax, 33]).handed, true);
    assert.deepEqual(w.call('HeapFree', [w.heap, 0, second.eax]), { eax: 1, handed: false });
    assert.equal(w.allocator.block(second.eax), null, 'free to the host too');
    assert.equal(w.call('HeapFree', [w.heap, 0, second.eax]).handed, true,
        'a second free is the host\'s to refuse');
    assert.equal(w.call('HeapSize', [w.heap, 0, second.eax]).handed, true);
    assert.deepEqual(w.call('HeapFree', [w.heap, 0, 0]), { eax: 1, handed: false },
        'a null pointer is TRUE');
});

test('slabs are taken of the arena four at a time, and given back when all four are', ()=>{
    const bytes = new Uint8Array(4 << 20);
    const { backend, guest, heap, other, allocator } = heapsOver(heapMemory(()=>bytes,
        ()=>new DataView(bytes.buffer)));
    const FOUR = SLAB * 4;
    /** Where the arena's blocks as long as four slabs are. */
    const fours = ()=>backend.owned(GUEST_HEAP).filter(at=>backend.block(at)?.size === FOUR
        && at !== guest.placement()?.longRows);
    const slabs = ()=>guest.diagnostics().slabs;
    /** Blocks of 4000 bytes, four to a slab, until so many slabs hold them.
     * @param {number} owner @param {number} until */
    const fill = (owner, until)=>{
        while (slabs() < until)
        {
            assert.notEqual(allocator.allocate(4000, { owner }), 0);
        }
    };
    fill(heap, 3);
    fill(other, 5);
    assert.equal(fours().length, 2);
    assert.ok(fours().every(at=>at % FOUR === 0));
    assert.ok(guest.destroyHeap(heap));
    assert.equal(slabs(), 2);
    // The two left are of either four; three let go are taken again before the arena is asked.
    fill(other, 5);
    assert.equal(fours().length, 2);
    assert.ok(guest.destroyHeap(other));
    assert.equal(slabs(), 0);
    assert.deepEqual(fours(), []);
});

test('at 64 bits every block starts on 16 bytes, the guest\'s and the host\'s, malloc\'s and'
    + ' HeapAlloc\'s', ()=>{
    const w = world64();
    /** @type {number[]} */
    const seen = [];
    for (let size = 0; size <= SMALL_LIMIT + 0x200; size += size < 1024 ? 7 : 61)
    {
        for (const name of ['HeapAlloc', 'malloc'])
        {
            const { eax, handed } = w.call(name, name === 'malloc' ? [size] : [w.heap, 0, size]);
            // A hand-over answers 0 here: the host's path is the allocator's own.
            const block = handed ? w.allocator.allocate(size, { owner: w.heap }) : eax;
            assert.ok(block !== 0);
            assert.equal(block % 16, 0, `${name}(${size}) at 0x${block.toString(16)}`);
            seen.push(block);
        }
    }
    assert.equal(w.allocator.allocate(0x510, { owner: w.heap }) % 16, 0, 'a large block too');
    assert.equal(new Set(seen).size, seen.length, 'each its own');
});

both('what the guest\'s path does not take goes to the host', w=>{
    w.allocator.free(w.allocator.allocate(8, { owner: w.heap }));
    assert.equal(w.call('HeapAlloc', [w.heap, 0, SMALL_LIMIT + 1]).handed, true, 'too large');
    assert.equal(w.call('HeapAlloc', [w.heap, 0x20, 8]).handed, true, 'a flag it does not take');
    assert.equal(w.call('HeapAlloc', [0, 0, 8]).handed, true, 'no heap');
    assert.equal(w.call('HeapAlloc', [w.heap + 0x100, 0, 8]).handed, true, 'not a heap');
    assert.equal(w.call('HeapAlloc', [0x7ff00000, 0, 8]).handed, true, 'outside the arena');
    const block = w.call('HeapAlloc', [w.heap, 1 | 4, 8]);
    assert.equal(block.handed, false, 'HEAP_NO_SERIALIZE and HEAP_GENERATE_EXCEPTIONS are taken');
    assert.equal(w.call('HeapFree', [w.other, 0, block.eax]).handed, true, 'another heap\'s');
    assert.equal(w.call('HeapSize', [w.other, 0, block.eax]).handed, true);
    assert.equal(w.call('HeapFree', [w.heap, 0, block.eax + 4]).handed, true, 'inside a cell');
    const large = w.allocator.allocate(0x100001, { owner: w.heap });
    assert.equal(w.call('HeapFree', [w.heap, 0, large]).handed, true, 'a block of the host\'s');
    assert.equal(w.call('free', [0x20]).handed, true, 'below the arena');
    assert.deepEqual(w.call('free', [0]), { eax: 0, handed: false });
    // The lock another thread holds: every path hands over.
    w.memory.writeU32(w.heap + CONTROL.LOCK, 1);
    assert.equal(w.call('HeapAlloc', [w.heap, 0, 8]).handed, true, 'the lock is held');
    assert.equal(w.call('HeapFree', [w.heap, 0, block.eax]).handed, true);
    const meanwhile = w.allocator.allocate(8, { owner: w.heap });
    assert.ok(meanwhile !== 0, 'the host allocates beside the cache');
    assert.ok(w.allocator.free(meanwhile));
    assert.equal(w.memory.readU32(w.heap + CONTROL.LOCK), 1, 'and leaves the lock as it was');
    w.memory.writeU32(w.heap + CONTROL.LOCK, 0);
    assert.deepEqual(w.call('HeapFree', [w.heap, 0, block.eax]), { eax: 1, handed: false });
});

both('the host takes and gives back a heap\'s lock in one step each, and leaves a held one'
    + ' alone', w=>{
    /** What each compare-and-swap found. @type {number[]} */
    const found = [];
    Object.assign(w.memory, {
        /** @param {number} at @param {number} expected @param {number} value */
        compareExchangeU32(at, expected, value){
            const was = w.memory.readU32(at);
            if (was === expected)
            {
                w.memory.writeU32(at, value);
            }
            found.push(was);
            return was;
        },
    });
    const block = w.allocator.allocate(8, { owner: w.heap });
    assert.ok(block !== 0);
    assert.deepEqual(found, [0, 1], 'taken free, and given back as one step too');
    assert.equal(w.memory.readU32(w.heap + CONTROL.LOCK), 0, 'and given back');
    // Held by a thread running on another executor: the host keeps off the cache.
    w.memory.writeU32(w.heap + CONTROL.LOCK, 1);
    const cache = w.guest.diagnostics();
    assert.ok(w.allocator.free(block));
    assert.deepEqual(found, [0, 1, 1]);
    assert.equal(w.memory.readU32(w.heap + CONTROL.LOCK), 1, 'still the other thread\'s');
    assert.deepEqual(w.guest.diagnostics().cached, cache.cached, 'the cache untouched');
});

both('what is zeroed is zero to the end of its last pointer, new or grown', (w, width)=>{
    w.allocator.free(w.allocator.allocate(100, { owner: w.heap }));
    const cell = w.call('HeapAlloc', [w.heap, 0, 100]).eax;
    // The sizes of its cell, 112 bytes.
    for (let size = 97; size <= 112; size++)
    {
        const whole = Math.ceil(size / width) * width;
        for (const [name, args] of /** @type {[string, number[]][]} */ ([
            ['HeapAlloc', [w.heap, HEAP_ZERO_MEMORY, size]], ['calloc', [1, size]]]))
        {
            w.ram().fill(0xcc, cell, cell + 112);
            w.call('free', [cell]);
            assert.deepEqual(w.call(name, args), { eax: cell, handed: false });
            assert.ok(w.ram().subarray(cell, cell + whole).every(byte=>byte === 0),
                `${name}, ${size}`);
        }
        w.call('HeapReAlloc', [w.heap, 0, cell, 41]);
        w.ram().fill(0xcc, cell, cell + 112);
        assert.deepEqual(w.call('HeapReAlloc', [w.heap, HEAP_ZERO_MEMORY, cell, size]),
            { eax: cell, handed: false });
        assert.ok(w.ram().subarray(cell, cell + 41).every(byte=>byte === 0xcc), 'kept');
        assert.ok(w.ram().subarray(cell + 41, cell + whole).every(byte=>byte === 0),
            `HeapReAlloc, ${size}`);
        assert.ok(w.ram().subarray(cell + whole, cell + 112).every(byte=>byte === 0xcc),
            'and nothing past it');
    }
});

both('HEAP_ZERO_MEMORY and calloc zero a recycled block, and a grown one past its old end', w=>{
    w.allocator.free(w.allocator.allocate(100, { owner: w.heap }));
    const dirty = w.call('HeapAlloc', [w.heap, 0, 100]).eax;
    w.ram().fill(0xaa, dirty, dirty + 100);
    assert.equal(w.call('HeapFree', [w.heap, 0, dirty]).handed, false);
    const zeroed = w.call('HeapAlloc', [w.heap, HEAP_ZERO_MEMORY, 99]);
    assert.deepEqual(zeroed, { eax: dirty, handed: false }, 'the same cell, last in first out');
    assert.ok(w.ram().subarray(dirty, dirty + 99).every(byte=>byte === 0));
    w.ram().fill(0xbb, dirty, dirty + 99);
    assert.equal(w.call('HeapReAlloc', [w.heap, HEAP_ZERO_MEMORY, dirty, 40]).eax, dirty);
    w.ram().fill(0xcc, dirty + 40, dirty + 112);
    assert.equal(w.call('HeapReAlloc', [w.heap, HEAP_ZERO_MEMORY, dirty, 110]).eax, dirty);
    assert.ok(w.ram().subarray(dirty, dirty + 40).every(byte=>byte === 0xbb), 'kept');
    assert.ok(w.ram().subarray(dirty + 40, dirty + 110).every(byte=>byte === 0), 'gained, zero');
    assert.equal(w.call('free', [dirty]).handed, false);
    const again = w.call('calloc', [11, 10]);
    assert.deepEqual(again, { eax: dirty, handed: false });
    assert.ok(w.ram().subarray(dirty, dirty + 110).every(byte=>byte === 0));
    assert.deepEqual(w.call('_msize', [dirty]), { eax: 110, handed: false });
    assert.equal(w.call('calloc', [0x10000, 0x10001]).handed, true, 'past 32 bits');
    assert.equal(w.call('calloc', [33, 32]).handed, true, 'past a kilobyte');
});

both('a full cache hands half back, and a slab whose cells all come back leaves the arena', w=>{
    const cells = SLAB / 64;
    /** @type {number[]} */
    const blocks = [];
    for (let i = 0; i < cells * 3; i++)
    {
        let { eax, handed } = w.call('malloc', [64]);
        if (handed)
        {
            eax = w.allocator.allocate(64, { owner: w.heap });
        }
        blocks.push(eax);
    }
    assert.equal(new Set(blocks).size, blocks.length);
    assert.equal(w.guest.diagnostics().slabs, 3);
    let handedOver = 0;
    for (const block of blocks)
    {
        if (w.call('free', [block]).handed)
        {
            handedOver++;
            assert.ok(w.allocator.free(block));
        }
    }
    assert.ok(handedOver > 0 && handedOver < blocks.length / 10,
        `${handedOver} frees found the cache full`);
    const d = w.guest.diagnostics();
    assert.ok(d.released >= 1, `slabs given back: ${JSON.stringify(d)}`);
    assert.ok(d.cached <= CACHE);
    assert.equal(w.allocator.owned(w.heap).length, 0);
});

both('HeapDestroy\'s half takes every slab and the handle with it', w=>{
    const before = w.backend.diagnostics().used;
    const heap = w.guest.createHeap();
    for (let i = 0; i < 50; i++)
    {
        const { eax, handed } = w.call('HeapAlloc', [heap, 0, 8 + i * 16]);
        if (handed)
        {
            assert.ok(w.allocator.allocate(8 + i * 16, { owner: heap }) !== 0);
        }
        else
        {
            assert.ok(eax !== 0);
        }
    }
    assert.ok(w.allocator.owned(heap).length === 50);
    assert.ok(w.guest.destroyHeap(heap));
    assert.equal(w.backend.diagnostics().used, before);
    assert.equal(w.memory.readU32(heap + CONTROL.MAGIC), 0);
    assert.equal(w.call('HeapAlloc', [heap, 0, 8]).handed, true, 'the handle is no heap now');
    assert.equal(w.guest.isHeap(heap), false);
});

both('a heap\'s handle is its control block, on a 64 KiB boundary, marked as a heap', w=>{
    for (const heap of [w.heap, w.other])
    {
        assert.equal(heap % 0x10000, 0);
        assert.equal(w.memory.readU32(heap + CONTROL.MAGIC), HEAP_MAGIC);
    }
    assert.deepEqual(w.guest.list(), [w.heap, w.other]);
});

both('thousands of random calls from both sides keep every block whole and apart', w=>{
    let state = 12345;
    const random = (/** @type {number} */ n)=>{
        state = Math.imul(state ^ state >>> 15, 0x2c1b3c6d) + 0x297a2d39 | 0;
        return (state >>> 0) % n;
    };
    /** @type {Map<number, { size: number, fill: number, heap: number }>} */
    const live = new Map();
    let guestCalls = 0;
    let hostCalls = 0;
    const heaps = [w.heap, w.other];
    const sizeOf = ()=>(random(8) === 0 ? 1025 + random(7000) : random(10) < 7
        ? random(129) : random(1025));
    /** @param {number} address @param {number} size @param {number} fill */
    const paint = (address, size, fill)=>{
        w.ram().fill(fill, address, address + size);
    };
    /** @param {number} address */
    const check = address=>{
        const { size, fill } = /** @type {{ size: number, fill: number }} */ (live.get(address));
        const bytes = w.ram().subarray(address, address + size);
        assert.ok(bytes.every(byte=>byte === fill), `block ${address.toString(16)} intact`);
    };
    for (let step = 0; step < 4000; step++)
    {
        const op = random(10);
        const byHost = random(4) === 0;
        if (op < 4 || live.size === 0)
        {
            const heap = heaps[random(2)];
            const size = sizeOf();
            let address = 0;
            const zero = random(3) === 0;
            if (!byHost)
            {
                const { eax, handed } = heap === w.heap && random(2) === 0
                    ? w.call(zero ? 'calloc' : 'malloc', zero ? [1, size] : [size])
                    : w.call('HeapAlloc', [heap, zero ? HEAP_ZERO_MEMORY : 0, size]);
                address = handed ? 0 : eax;
                guestCalls += handed ? 0 : 1;
            }
            if (address === 0)
            {
                address = w.allocator.allocate(size, { owner: heap });
                hostCalls++;
                if (zero)
                {
                    w.ram().fill(0, address, address + size);
                }
            }
            assert.ok(address !== 0 && address % 8 === 0);
            if (zero)
            {
                assert.ok(w.ram().subarray(address, address + size).every(byte=>byte === 0));
            }
            for (const [other, block] of live)
            {
                assert.ok(address + Math.max(size, 1) <= other
                    || other + Math.max(block.size, 1) <= address,
                `${address.toString(16)}+${size} overlaps ${other.toString(16)}+${block.size}`);
            }
            const fill = 1 + random(255);
            paint(address, size, fill);
            live.set(address, { size, fill, heap });
            continue;
        }
        const keys = [...live.keys()];
        const address = keys[random(keys.length)];
        const block = /** @type {{ size: number, fill: number, heap: number }} */ (
            live.get(address));
        check(address);
        if (op < 7)
        {
            const size = byHost ? w.allocator.block(address)?.size
                : random(2) === 0 ? w.call('_msize', [address]) : w.call('HeapSize',
                    [block.heap, 0, address]);
            const answered = typeof size === 'number' ? size
                : size?.handed ? w.allocator.block(address)?.size : size?.eax;
            assert.equal(answered, block.size, 'the size asked for');
            live.delete(address);
            let freed = false;
            if (!byHost)
            {
                const { handed } = random(2) === 0 ? w.call('free', [address])
                    : w.call('HeapFree', [block.heap, 0, address]);
                freed = !handed;
                guestCalls += handed ? 0 : 1;
            }
            if (!freed)
            {
                assert.ok(w.allocator.free(address));
                hostCalls++;
            }
            assert.equal(w.allocator.block(address), null);
            continue;
        }
        // Resized: in place when it fits, and moved by the host otherwise.
        const size = sizeOf();
        const { eax, handed } = byHost ? { eax: 0, handed: true } : random(2) === 0
            ? w.call('realloc', [address, size]) : w.call('HeapReAlloc',
                [block.heap, 0, address, size]);
        let moved = eax;
        if (handed)
        {
            hostCalls++;
            if (w.allocator.resize(address, size))
            {
                moved = address;
            }
            else
            {
                moved = w.allocator.allocate(size, { owner: block.heap });
                w.ram().copyWithin(moved, address, address + Math.min(size, block.size));
                assert.ok(w.allocator.free(address));
            }
        }
        else
        {
            guestCalls++;
            assert.ok(moved === address || w.allocator.block(address) === null && size > block.size,
                'in place, or the smaller cell given back');
        }
        live.delete(address);
        const kept = Math.min(size, block.size);
        assert.ok(w.ram().subarray(moved, moved + kept).every(byte=>byte === block.fill));
        paint(moved, size, block.fill);
        live.set(moved, { size, fill: block.fill, heap: block.heap });
        assert.equal(w.allocator.block(moved)?.size, size);
    }
    for (const address of live.keys())
    {
        check(address);
        assert.equal(w.allocator.block(address)?.size, live.get(address)?.size);
    }
    const owned = new Set([...w.allocator.owned(w.heap), ...w.allocator.owned(w.other)]);
    assert.deepEqual([...owned].sort((a, b)=>a - b), [...live.keys()].sort((a, b)=>a - b),
        'the host walks exactly the live blocks');
    assert.ok(guestCalls > hostCalls, `${guestCalls} in the guest, ${hostCalls} in the host`);
});

test('at 64 bits a pointer or a size with an upper half is the host\'s, its arguments as they came',
    ()=>{
        const w = world64();
        // Each class a size's low half falls in has a cell cached: only the upper half
        // can send these calls to the host.
        for (const size of [8, 24])
        {
            w.allocator.free(w.allocator.allocate(size, { owner: w.heap }));
        }
        const block = w.call('HeapAlloc', [w.heap, 0, 24]);
        assert.equal(block.handed, false);
        const high = BigInt(block.eax) | 1n << 32n;
        assert.equal(w.allocator.block(Number(high)), null);
        assert.equal(w.allocator.resize(Number(high), 8), false);
        assert.equal(w.allocator.free(Number(high)), false);
        const huge = 1n << 32n | 8n;
        assert.equal(w.call('HeapAlloc', [w.heap, 0, huge]).handed, true, 'a size past 32 bits');
        assert.equal(w.call('malloc', [huge]).handed, true);
        assert.equal(w.call('calloc', [1n << 32n, 1]).handed, true);
        assert.equal(w.call('calloc', [1, 1n << 32n]).handed, true);
        assert.equal(w.call('calloc', [1n << 63n, 2]).handed, true, 'a product past 64 bits');
        assert.equal(w.call('calloc', [2, 1n << 63n]).handed, true);
        for (const name of ['HeapFree', 'HeapSize'])
        {
            assert.equal(w.call(name, [w.heap, 0, high]).handed, true, `${name} of a pointer`
                + ' whose low half is a cell');
        }
        assert.equal(w.call('HeapReAlloc', [w.heap, 0, high, 16]).handed, true);
        assert.equal(w.call('HeapReAlloc', [w.heap, 0, block.eax, huge]).handed, true,
            'a new size past 32 bits, R9 given back');
        for (const name of ['free', '_msize'])
        {
            assert.equal(w.call(name, [high]).handed, true, name);
        }
        assert.equal(w.call('realloc', [high, 16]).handed, true);
        assert.equal(w.call('realloc', [block.eax, huge]).handed, true);
        assert.deepEqual(w.call('HeapSize', [w.heap, 0, block.eax]), { eax: 24, handed: false },
            'and the block as it was');
        assert.deepEqual(w.call('HeapFree', [w.heap, 0, block.eax]), { eax: 1, handed: false });
    });

both('a thread that does not see a cell\'s slab yet hands its pointer to the host', w=>{
    const cell = w.allocator.allocate(24, { owner: w.heap });
    const { dirBase, directory } = /** @type {import('./guest-heap.js').Placement} */ (
        w.guest.placement());
    const word = directory + Math.floor((cell - dirBase) / SLAB) * 4;
    const record = w.memory.readU32(word);
    const seen = w.memory.readBytes(record, RECORD.SIZES);
    const handed = ()=>['HeapFree', 'HeapSize'].map(name=>w.call(name, [w.heap, 0, cell]).handed);
    w.memory.writeU32(word, 0);
    assert.deepEqual(handed(), [true, true], 'the directory does not name it');
    w.memory.writeU32(word, record);
    w.memory.fillBytes(record, 0, RECORD.SIZES);
    assert.deepEqual(handed(), [true, true], 'its record is zeros');
    w.memory.writeBytes(record, seen);
    assert.deepEqual(w.call('HeapFree', [w.heap, 0, cell]), { eax: 1, handed: false });
});

test('a host allocation and release use the small block words directly', async()=>{
    const bytes = new Uint8Array(4 << 20);
    const view = new DataView(bytes.buffer);
    const { allocator, heap } = heapsOver(heapMemory(()=>bytes, ()=>view));
    let freed = false;
    const made = await bytesPerCall(()=>{
        freed = allocator.free(allocator.allocate(80, heap));
    });
    assert.ok(freed);
    assert.ok(made < 8, `${made} bytes a block`);
});

both('owned byte totals follow guest size words and the larger arena blocks', w=>{
    const small = w.allocator.allocate(37, { owner: w.heap });
    const large = w.allocator.allocate(SMALL_LIMIT + 1, w.heap);
    const extra = w.allocator.allocate(12, { owner: w.other });
    assert.ok(small && large && extra);
    assert.equal(w.allocator.freeTotal(), w.backend.diagnostics().free);
    assert.equal(w.allocator.ownedBytes(w.heap, 8), 37 + SMALL_LIMIT + 1 + 16);
    assert.ok(w.allocator.resize(small, 22));
    assert.equal(w.allocator.ownedBytes(w.heap, 0), 22 + SMALL_LIMIT + 1);
    assert.ok(w.allocator.free(small));
    assert.equal(w.allocator.ownedBytes(w.heap, 0), SMALL_LIMIT + 1);
});
