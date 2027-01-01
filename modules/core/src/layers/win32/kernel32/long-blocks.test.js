/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The blocks past the cells' size that the guest frees and takes again by itself
 * (`long-blocks-guest.js`) against a list of what the program holds: seeded programs through the
 * routines of either width, what they hand over answered by the host's half, and every call handed
 * over with the guest's memory as it was.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { compiledAt } from '../../../system/guest-code.js';
import { compileModule } from '../../../../scripts/guest-code/compile.mjs';
import { DATA, equivalence, random } from '../../../../scripts/guest-code/equivalence.mjs';
import { ARENA, HEAP_REALLOC_IN_PLACE_ONLY, HEAP_ZERO_MEMORY, both } from '../../../../../../tools/fixtures/guest-heap-world.mjs';
import { COMPILED } from './long-blocks-guest.calls.js';
import * as sources from './long-blocks-guest.js';
import { CACHE, CONTROL, RECORD, SLAB_SHIFT } from './guest-heap.js';
import { createLongBlocks } from './long-blocks.js';

const { BLOCK, BUSY, GIVEN, HEAP_OF, KINDS, LIVE, PLACE_BYTES, ROOM, ROW_BYTES, SETS, SET_BYTES,
    SHELF_BYTES, SHELVES, SIZE_SHIFT, STATE, kindOf, placesOf } = sources;

/** @typedef {{ at: number, size: number, tag: number, heap: number }} Live */

const SIZES = [5000, 5000, 9000, 20_000, 70_000, 70_001, 300_000, 0x100000, 0x100001, 4096, 4097,
    64, 100, 300, 900];
const filled = Buffer.alloc(0x110000);
/** Whether every one of them is `value`. @param {Uint8Array} bytes @param {number} value */
const isAll = (bytes, value)=>Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length)
    .equals(filled.fill(value, 0, bytes.length).subarray(0, bytes.length));

both('seeded programs: no block is two\'s, its size and bytes are its own, and zeroes where asked',
    (w, width)=>{
        const next = random(5);
        /** @type {Live[]} */
        let live = [];
        /** @type {Record<string, number[]>} */
        const answered = {};
        /** Cells that became a larger cell, and a long block. */
        const moves = [0, 0];
        let before = new Uint8Array(0);
        /** A call by the guest's routine: null where it was handed over, nothing changed.
         * @param {string} name @param {number[]} args @returns {number | null} */
        const call = (name, args)=>{
            before = w.ram().slice(ARENA.base, ARENA.base + ARENA.size);
            const { eax, handed } = w.call(name, args);
            (answered[name] ??= [0, 0])[handed ? 1 : 0]++;
            if (!handed)
            {
                return eax;
            }
            assert.ok(Buffer.from(w.ram().buffer, w.ram().byteOffset + ARENA.base, ARENA.size)
                .equals(before), `${name} handed over as it was made`);
            return null;
        };
        const bytesOf = (/** @type {Live} */ { at, size })=>w.ram().subarray(at, at + size);
        /** @param {number} at @param {number} size @param {number} heap @param {boolean} zeroes */
        const placed = (at, size, heap, zeroes)=>{
            assert.equal(at % (width === 8 ? 16 : 8), 0);
            assert.ok(live.every(one=>at + size <= one.at || one.at + one.size <= at),
                'over a block the program has');
            const block = { at, size, heap, tag: 1 + next() % 250 };
            assert.ok(!zeroes || isAll(bytesOf(block), 0), 'zeroes');
            bytesOf(block).fill(block.tag);
            live.push(block);
        };
        /** @param {number} heap @param {number} size @param {boolean} zeroes */
        const byHost = (heap, size, zeroes)=>{
            const at = w.allocator.allocate(size, { owner: heap });
            zeroes && at !== 0 && w.ram().fill(0, at, at + size);
            return at;
        };
        const take = ()=>{
            const base = SIZES[next() % SIZES.length];
            const size = Math.max(1, base - next() % 3 * (next() % 200));
            const heap = next() % 3 === 0 ? w.other : w.heap;
            const zeroes = next() % 2 === 0;
            const [name, args] = heap === w.other || next() % 2 === 0
                ? ['HeapAlloc', [heap, zeroes ? HEAP_ZERO_MEMORY : 0, size]]
                : zeroes ? ['calloc', [1, size]] : ['malloc', [size]];
            const at = call(/** @type {string} */ (name), /** @type {number[]} */ (args))
                ?? byHost(heap, size, zeroes);
            at !== 0 && placed(at, size, heap, zeroes);
        };
        const give = ()=>{
            const [{ at, heap, size, tag }] = live.splice(next() % live.length, 1);
            assert.ok(isAll(w.ram().subarray(at, at + size), tag), 'its own bytes');
            const byHeap = next() % 2 === 0;
            if (call(byHeap ? 'HeapFree' : 'free', byHeap ? [heap, 0, at] : [at]) === null)
            {
                assert.equal(w.allocator.block(at)?.size, size);
                assert.equal(w.allocator.free(at), true);
            }
            // Given back once: neither side takes it again.
            assert.equal(call('free', [at]), null);
            assert.equal(call('_msize', [at]), null);
            assert.equal(w.allocator.block(at), null);
            assert.equal(w.allocator.free(at), false);
        };
        const change = ()=>{
            const block = live[next() % live.length];
            const by = next() % [300, 6000][next() % 2];
            const size = Math.max(1, block.size + (next() % 4 === 0 ? -by : by));
            const byHeap = next() % 2 === 0;
            const zeroes = byHeap && next() % 2 === 0;
            const stays = byHeap && next() % 2 === 0;
            const at = call(byHeap ? 'HeapReAlloc' : 'realloc', byHeap
                ? [block.heap, (stays ? HEAP_REALLOC_IN_PLACE_ONLY : 0)
                    | (zeroes ? HEAP_ZERO_MEMORY : 0), block.at, size] : [block.at, size]);
            if (at === null && !w.allocator.resize(block.at, size))
            {
                return;
            }
            if (at !== null && at !== block.at)
            {
                assert.ok(!stays, 'asked to stay');
                assert.equal(w.allocator.block(block.at), null, 'the old one is free');
                assert.equal(w.allocator.block(at)?.owner, block.heap);
                assert.equal(at % (width === 8 ? 16 : 8), 0);
                assert.ok(live.every(one=>one === block || at + size <= one.at
                    || one.at + one.size <= at), 'over a block the program has');
                moves[size > 4096 ? 1 : 0]++;
                block.at = at;
            }
            const grown = w.ram().subarray(block.at + block.size, block.at + size);
            assert.ok(at === null || !zeroes || isAll(grown, 0), 'its new part');
            assert.ok(isAll(w.ram().subarray(block.at, block.at + Math.min(size, block.size)),
                block.tag));
            block.size = size;
            bytesOf(block).fill(block.tag);
        };
        for (let turn = 0; turn < 2400; turn++)
        {
            const what = next() % 20;
            if (live.length === 0 || what < (turn % 500 < 300 ? 8 : 5))
            {
                take();
            }
            else if (what < 12)
            {
                give();
            }
            else if (what < 19)
            {
                change();
            }
            else
            {
                const { at, size, heap } = live[next() % live.length];
                const byHeap = next() % 2 === 0;
                assert.equal(call(byHeap ? 'HeapSize' : '_msize', byHeap ? [heap, 0, at] : [at])
                    ?? w.allocator.block(at)?.size, size);
                // Another heap's is no block of this one.
                byHeap && assert.equal(call('HeapSize', [heap ^ w.heap ^ w.other, 0, at]), null);
            }
            if (turn % 100 === 99)
            {
                for (const heap of [w.heap, w.other])
                {
                    const own = live.filter(one=>one.heap === heap);
                    assert.deepEqual(w.allocator.owned(heap).sort((a, b)=>a - b),
                        own.map(one=>one.at).sort((a, b)=>a - b));
                    assert.equal(w.allocator.ownedBytes(heap, 0),
                        own.reduce((sum, one)=>sum + one.size, 0));
                }
            }
        }
        for (const [name, [guest, host]] of Object.entries(answered))
        {
            assert.ok(guest > 10 && host > 0, `${name}: ${guest} the guest's, ${host} the host's`);
        }
        assert.equal(Object.keys(answered).length, 9);
        assert.ok(moves[0] > 10 && moves[1] > 0, `cells moved by the guest: ${moves}`);
        // What a heap has left goes with it, off its shelves too.
        w.guest.destroyHeap(w.other);
        // The caller's then, as HeapDestroy has it: no cell, and no block off a shelf twice.
        assert.ok(w.allocator.owned(w.other).every(at=>live.some(one=>one.at === at)
            && w.allocator.free(at)));
        live = live.filter(one=>one.heap === w.heap);
        live.splice(0).forEach(({ at })=>assert.equal(w.allocator.free(at), true));
        w.allocator.giveBackKept?.();
        const { live: rows, onShelves } = /** @type {any} */ (w.allocator.diagnostics()).long;
        assert.deepEqual([rows, onShelves], [0, 0]);
    });

both('blocks of one size asked for over and over are laid down several at a time', w=>{
    const COUNT = 64;
    /** @type {number[]} */
    const blocks = [];
    let came = 0;
    for (let one = 0; one < COUNT; one++)
    {
        const { eax, handed } = w.call('malloc', [6000]);
        came += handed ? 1 : 0;
        const at = handed ? w.allocator.allocate(6000, { owner: w.heap }) : eax;
        assert.ok(blocks.every(other=>Math.abs(other - at) >= 6000), 'each its own');
        blocks.push(at);
    }
    assert.ok(came < COUNT / 4, `${came} of ${COUNT} came to the host`);
    // All of them were the program's, and each free finds its block.
    const frees = blocks.filter(at=>w.call('free', [at]).handed && !w.allocator.free(at));
    assert.deepEqual(frees, []);
    assert.deepEqual(w.allocator.owned(w.heap), []);
});

both('the host takes no block off a shelf, and what it frees lies on none', w=>{
    for (const size of [6000, 30_720, 100_000])
    {
        const freed = w.allocator.allocate(size, { owner: w.heap });
        assert.equal(w.call('free', [freed]).handed, false, 'on its shelf');
        // A surface's pixels, say, whose pages are watched: no block the guest may hand out.
        const pixels = w.allocator.allocate(size, { owner: w.heap });
        assert.notEqual(pixels, freed);
        assert.equal(w.allocator.block(freed), null, 'where it was');
        assert.deepEqual(w.call('malloc', [size]), { eax: freed, handed: false });
        assert.ok(w.allocator.free(pixels));
        assert.equal(w.backend.block(pixels), null, 'the arena\'s at once');
        assert.notEqual(w.call('malloc', [size]).eax, pixels);
    }
});

both('room the shelves hold is the arena\'s where no other is left', w=>{
    const size = 0x90000;
    /** As many as the arena has room for. */
    const fill = ()=>{
        /** @type {number[]} */
        const all = [];
        for (let at = 1; at !== 0; at !== 0 && all.push(at))
        {
            at = w.allocator.allocate(size, { owner: w.heap });
        }
        return all;
    };
    const blocks = fill();
    assert.ok(blocks.length >= 4);
    assert.equal(w.call('free', [blocks[0]]).handed, false);
    assert.equal(w.call('free', [blocks[1]]).handed, true, 'one place has the shelf of this kind');
    const { free, used, long } = /** @type {any} */ (w.allocator.diagnostics());
    assert.equal(long.bytesOnShelves, size);
    assert.equal(w.allocator.freeTotal(), free);
    assert.equal(w.backend.freeTotal(), free - size, 'free, though the arena has it placed');
    assert.equal(w.backend.diagnostics().used, used + size);
    assert.notEqual(w.allocator.blockAbove(blocks[0] - 1)?.owner, w.heap);
    assert.equal(w.allocator.blockAbove(blocks[1] - 1)?.owner, w.heap);
    assert.ok(w.allocator.free(blocks[1]));
    assert.deepEqual([...fill(), ...blocks.slice(2)].sort((a, b)=>a - b),
        blocks.sort((a, b)=>a - b), 'both are found again');
});

test('a block that stood on its shelf from one look to the next is given back', ()=>{
    const words = new Map();
    const freed = /** @type {number[]} */ ([]);
    const clock = { ms: 0 };
    const [heap, rows, block] = [0x10000, 0x40000, 0x50000];
    const long = createLongBlocks({
        allocator: /** @type {any} */ ({ block: ()=>({ capacity: 6000 }),
            free: (/** @type {number} */ at)=>freed.push(at) > 0 }),
        memory: /** @type {any} */ ({ readU32: (/** @type {number} */ at)=>words.get(at) ?? 0,
            writeU32: (/** @type {number} */ at, /** @type {number} */ value)=>
                void words.set(at, value) }),
        heaps: ()=>[heap], now: ()=>clock.ms });
    long.begin(rows);
    long.placed(heap, block, 5000);
    const memory = { u32: (/** @type {number} */ at)=>words.get(at) ?? 0,
        exchangePair: (/** @type {number} */ at, /** @type {number} */ low,
            /** @type {number} */ high, /** @type {number} */ nextLow,
            /** @type {number} */ nextHigh)=>
        {
            assert.deepEqual([memory.u32(at), memory.u32(at + 4)], [low, high]);
            words.set(at, nextLow);
            words.set(at + 4, nextHigh);
            return 1;
        },
    };
    const row = sources.rowOf(memory, rows, block);
    assert.notEqual(row, 0);
    assert.equal(sources.layDown(memory, row, block), 1);
    clock.ms = 9999;
    long.rested();
    clock.ms = 10_000;
    long.rested();
    clock.ms = 19_999;
    long.rested();
    assert.deepEqual(freed, []);
    clock.ms = 20_000;
    long.rested();
    assert.deepEqual(freed, [block]);
    assert.equal(sources.rowOf(memory, rows, block), 0);
});

test('what it has of the cells is what guest-heap.js lays out', ()=>{
    assert.deepEqual([sources.SLAB_SHIFT, 0, sources.CELL_BYTES, sources.SLAB_BASE,
        sources.SLAB_CELLS, sources.SLAB_CLASS, sources.SIZES],
    [SLAB_SHIFT, RECORD.HEAP, RECORD.CELL, RECORD.BASE, RECORD.CELLS, RECORD.CLASS,
        RECORD.SIZES]);
    assert.deepEqual([0, 0, sources.CLASSES, sources.CLASS_SHIFT, sources.ENTRIES, sources.CACHE],
        [CONTROL.LOCK, CONTROL.COUNT, CONTROL.CLASSES, CONTROL.CLASS_SHIFT, CONTROL.ENTRIES,
            CACHE]);
});

/** From DATA: the rows, a heap, the cells' tables and two slabs' records; further on the slabs, and
 * the long blocks. */
const ROWS = DATA;
const HEAP = DATA + SETS * SET_BYTES;
const BYTES = SETS * SET_BYTES + sources.CONTROL_BYTES;
const BLOCKS = DATA + 0x40000;
const PLACED = { ROWS, ARENA_FROM: HEAP, ARENA_BYTES: 0x80000, RUNTIME_HEAP: HEAP,
    DIRECTORY: DATA + BYTES, CLASS_MAP: DATA + BYTES + 0x80 };
const RECORDS = BYTES + 0x300;
/** Two slabs, of cells of 32 bytes and of 64, by where each lies in the arena. */
const SLABS = [{ granule: 5, cell: 32, cls: 3 }, { granule: 6, cell: 64, cls: 7 }]
    .map((slab, index)=>({ ...slab, base: HEAP + slab.granule * 0x4000,
        record: RECORDS + index * 0x500 }));
const HANDED = { host: ()=>0x0badf00d };
/** Code of either width with its tables. @param {any} fn */
const placedCode = fn=>({ ...fn, code: compiledAt(fn, 0, 0, Object.fromEntries(
    Object.keys(fn.tables ?? {}).map(table=>[table, /** @type {any} */ (PLACED)[table]]))) });
/** @param {any} module */
const given = module=>{
    for (const [table, value] of Object.entries(PLACED))
    {
        module[table][0] = value;
    }
};
/** Rows, some on shelves, for blocks of a page or two that lie in `BLOCKS`.
 * @param {() => number} next */
function shelvesOf(next){
    const bytes = new Uint8Array(RECORDS + 0xa00);
    const view = new DataView(bytes.buffer);
    view.setUint32(HEAP - DATA + 4, 0x50414548, true);
    /** @type {{ block: number, size: number, room: number, live: boolean }[]} */
    const blocks = [];
    for (let one = 0; one < 12; one++)
    {
        const block = BLOCKS + one * 0x4000 + (one === 5 ? 8 : 0);
        const room = 4104 + next() % 1200 * 8;
        const size = 4097 + next() % (room - 4096);
        const set = (block >>> 12 ^ block >>> 17 ^ block >>> 22) & SETS - 1;
        let at = set * SET_BYTES;
        while (view.getUint32(at, true) !== 0)
        {
            at += ROW_BYTES;
        }
        const kind = kindOf(room);
        const place = HEAP - DATA + SHELVES + kind * SHELF_BYTES
            + next() % placesOf(kind) * PLACE_BYTES;
        const isOn = next() % 2 === 0 && view.getUint32(place, true) === 0;
        view.setUint32(at + BLOCK, block, true);
        view.setUint32(at + STATE, isOn ? 0 : (size << SIZE_SHIFT | LIVE
            | (next() % 2 === 0 ? GIVEN : 0)) >>> 0, true);
        view.setUint32(at + ROOM, room, true);
        view.setUint32(at + HEAP_OF, HEAP, true);
        if (isOn)
        {
            view.setUint32(place, DATA + at, true);
            view.setUint32(place + 4, room, true);
        }
        blocks.push({ block, size, room, live: !isOn });
    }
    // The cells: some live, those of the larger in their cache, and the other's cache with room
    // for more or none; now and then the lock held.
    bytes.fill(7, BYTES + 0x80, BYTES + 0x80 + 513);
    bytes.fill(3, BYTES + 0x80, BYTES + 0x80 + 5);
    for (const { granule, cell, cls, base, record } of SLABS)
    {
        view.setUint32(BYTES + granule * 4, DATA + record, true);
        for (const [at, value] of [[0, HEAP], [sources.CELL_BYTES, cell],
            [sources.SLAB_BASE, base], [sources.SLAB_CELLS, 0x4000 / cell],
            [sources.SLAB_CLASS, cls]])
        {
            view.setUint32(record + at, value, true);
        }
        const area = HEAP - DATA + sources.CLASSES + (cls << sources.CLASS_SHIFT);
        const count = cls === 3 ? [0, 50, 127][next() % 3] : next() % 4;
        view.setUint32(area, count, true);
        for (let one = 0; one < count; one++)
        {
            const entry = area + sources.ENTRIES + one * 8;
            view.setUint32(entry, base + (100 + one) * cell, true);
            view.setUint32(entry + 4, DATA + record + sources.SIZES + (100 + one) * 2, true);
        }
    }
    for (let one = 0; one < 8; one++)
    {
        const size = next() % 4 === 0 ? 0 : 1 + next() % 32;
        view.setUint16(SLABS[0].record + sources.SIZES + one * 2, size, true);
        blocks.push({ block: SLABS[0].base + one * 32, size: 33 + next() % 40, room: 64,
            live: size !== 0 });
    }
    view.setUint32(HEAP - DATA, next() % 6 === 0 ? 1 : 0, true);
    // A place another thread is at.
    const busy = HEAP - DATA + SHELVES + next() % KINDS * SHELF_BYTES;
    view.getUint32(busy, true) === 0 && view.setUint32(busy, BUSY, true);
    return { memory: /** @type {[number, Uint8Array][]} */ ([[DATA, bytes]]), blocks };
}
/** A call of each, by one of the blocks. @param {() => number} next @param {{ block: number,
 *     size: number, room: number }} one @returns {[string, number[]][]} */
const callsOf = (next, { block, size, room })=>{
    const heap = next() % 8 === 0 ? HEAP + 8 : HEAP;
    const at = next() % 8 === 0 ? block + 4096 : block;
    const flags = next() % 8 === 0 ? 0x100 : 0;
    const other = [size, size, room, room + 1, room >>> 1, 4096, 5000][next() % 7];
    return [['longAlloc', [heap, flags, size]], ['longFree', [heap, 0, at]],
        ['longSize', [heap, 0, at]], ['longReAlloc', [heap, flags, at, other]],
        ['longMalloc', [size]], ['longCalloc', [1, next() % 8 === 0 ? 0x200000 : size]],
        ['longFreeOfC', [at]], ['longMsize', [at]], ['longRealloc', [at, other]]];
};

test('each answers and writes as its JavaScript at either width', ()=>{
    given(sources);
    const placed = (/** @type {32 | 64} */ bits)=>Object.fromEntries(Object.entries(COMPILED)
        .map(([name, fn])=>[name, placedCode(fn.at(bits))]));
    const { same } = equivalence(/** @type {any} */ (placed(32)), sources, undefined,
        /** @type {any} */ (placed(64)));
    const next = random(23);
    /** @type {Record<string, number[]>} */
    const taken = {};
    for (let round = 0; round < 300; round++)
    {
        const { memory, blocks } = shelvesOf(next);
        for (const [name, stack] of callsOf(next, blocks[next() % blocks.length]))
        {
            (taken[name] ??= [0, 0])[same(name, { stack, memory }, HANDED).handedOver ? 1 : 0]++;
        }
    }
    for (const [name, [answered, handed]] of Object.entries(taken))
    {
        assert.ok(answered > 10 && handed > 10, `${name}: ${answered} answered, ${handed} not`);
    }
});

test('a call that loses its exchange to another thread is the host\'s, with nothing changed',
    async()=>{
        const source = await readFile(new URL('./long-blocks-guest.js', import.meta.url), 'utf8');
        given(sources);
        // Each exchange another thread can win, lost in turn: a place taken, a place filled, the
        // block no longer the program's.
        for (const [what, by] of /** @type {const} */ ([
            ['exchangePair(place, row, room, 0, 0)', 'exchangePair(place, row ^ 16, room, 0, 0)'],
            ['exchangePair(place, 0, 0, BUSY, 0)', 'exchangePair(place, 8, 0, BUSY, 0)'],
            ['exchangePair(row, block, state, block, 0)',
                'exchangePair(row, block, state ^ 4, block, 0)'],
            ['exchangePair(row, block >>> 0, state,', 'exchangePair(row, block >>> 0, state ^ 4,'],
        ]))
        {
            assert.ok(source.includes(what), what);
            const text = source.replaceAll(what, by);
            const lost = await import(`data:text/javascript,${encodeURIComponent(text)}`);
            given(lost);
            const compiled = (/** @type {32 | 64} */ bits)=>Object.fromEntries(compileModule(text,
                { bits, file: 'lost.js', values: lost }).map((/** @type {any} */ fn)=>
                [fn.name, placedCode(fn)]));
            const { same } = equivalence(/** @type {any} */ (compiled(32)), lost, undefined,
                /** @type {any} */ (compiled(64)));
            const next = random(31);
            let held = 0;
            for (let round = 0; round < 12; round++)
            {
                const { memory, blocks } = shelvesOf(next);
                for (const [name, stack] of callsOf(next, blocks[next() % blocks.length]))
                {
                    // `same` holds a call handed over to memory and registers as it found them.
                    held += same(name, { stack, memory }, HANDED).handedOver ? 1 : 0;
                }
            }
            assert.ok(held > 40, `${what}: ${held}`);
        }
    });
