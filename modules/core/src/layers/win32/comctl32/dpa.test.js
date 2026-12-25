/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DATA_ORDINALS, createDataStructureFunctions } from './dpa.js';
import { guestOver, recordingGuest } from '../common/guest.fixture.js';
import { callExportAt } from '../../bridge/internal/host-call.js';

/**
 * A guest of plain memory, a heap that remembers each block's size, and
 * callbacks that are JavaScript functions at made-up addresses.
 *
 * @param {4 | 8} [pointerSize]
 */
function machine(pointerSize = 4){
    const memory = new Uint8Array(0x40000);
    const sizes = new Map();
    let next = 0x1000;
    const allocate = (/** @type {number} */ bytes)=>{
        const at = next;
        next += Math.max(16, bytes + 15 & ~15);
        sizes.set(at, bytes);
        memory.fill(0, at, at + bytes);
        return at;
    };
    /** @type {Record<string, (args: number[]) => number>} */
    const kernel32 = {
        GetProcessHeap: ()=>0x77,
        HeapAlloc: ([, , bytes])=>allocate(bytes),
        HeapReAlloc: ([, , old, bytes])=>{
            const at = allocate(bytes);
            memory.copyWithin(at, old, old + Math.min(sizes.get(old), bytes));
            return at;
        },
        HeapFree: ([, , at])=>(sizes.delete(at) ? 1 : 0),
        LocalAlloc: ([, bytes])=>allocate(bytes),
        LocalReAlloc: ([old, bytes])=>kernel32.HeapReAlloc([0, 0, old, bytes]),
        LocalFree: ([at])=>(sizes.delete(at) ? 0 : at),
        LocalSize: ([at])=>sizes.get(at) ?? 0,
        SetLastError: ()=>0,
    };
    /** @type {Map<number, (...args: number[]) => number>} */
    const callbacks = new Map();
    const f = createDataStructureFunctions({
        guest: guestOver(memory, pointerSize),
        kernel32: name=>kernel32[name],
        call: (entry, args)=>/** @type {any} */ (callbacks.get(entry))(...args),
    });
    const run = (/** @type {string} */ name, /** @type {number[]} */ args)=>
        /** @type {any} */ (f)[name].handler(args);
    const view = new DataView(memory.buffer);
    return { f, run, memory, view, callbacks, allocate };
}

test('a DPA keeps its count and pointers where the SDK macros read them', ()=>{
    const { run, view } = machine();
    const dpa = run('DPA_Create', [0]);
    assert.equal(run('DPA_SetPtr', [dpa, 1, 6]), 1, 'past the end');
    assert.equal(run('DPA_SetPtr', [dpa, 0, 5]), 1, 'the gap filled');
    assert.equal(run('DPA_InsertPtr', [dpa, 1, 1]), 1);
    assert.equal(run('DPA_InsertPtr', [dpa, 9, 2]), 3, 'past the end appends');
    assert.equal(run('DPA_InsertPtr', [dpa, 0x7fffffff, 4]), 4, 'DPA_APPEND');
    // DPA_GetPtrCount and DPA_FastGetPtr read the structure itself.
    assert.equal(view.getInt32(dpa, true), 5);
    const block = view.getUint32(dpa + 4, true);
    assert.deepEqual([0, 1, 2, 3, 4].map(i=>view.getUint32(block + i * 4, true)), [5, 1, 6, 2, 4]);
    assert.equal(run('DPA_GetPtr', [dpa, 5]), 0, 'NULL past the end');
    assert.equal(run('DPA_GetPtrIndex', [dpa, 6]), 2);
    assert.equal(run('DPA_DeletePtr', [dpa, 2]), 6);
    assert.equal(run('DPA_DeletePtr', [dpa, -1]), 0);
    assert.equal(run('DPA_GetPtr', [dpa, 3]), 4);
    const copy = run('DPA_Clone', [dpa, 0]);
    assert.equal(view.getInt32(copy, true), 4);
    assert.equal(run('DPA_DeleteAllPtrs', [dpa]), 1);
    assert.equal(view.getInt32(dpa, true), 0);
    assert.equal(run('DPA_GetPtr', [copy, 0]), 5, 'the clone has its own pointers');
    assert.equal(run('DPA_Destroy', [dpa]), 1);
});

test('a DPA sorts stably and searches sorted with its insertion point', async()=>{
    const { run, callbacks } = machine();
    callbacks.set(0x500, (a, b)=>(a >> 4) - (b >> 4));
    const dpa = run('DPA_Create', [4]);
    for (const value of [0x31, 0x12, 0x32, 0x11, 0x50])
    {
        run('DPA_InsertPtr', [dpa, 0x7fffffff, value]);
    }
    assert.equal(await run('DPA_Sort', [dpa, 0x500, 0]), 1);
    assert.deepEqual([0, 1, 2, 3, 4].map(i=>run('DPA_GetPtr', [dpa, i])),
        [0x12, 0x11, 0x31, 0x32, 0x50], 'equal keys keep their order');
    assert.ok([2, 3].includes(await run('DPA_Search', [dpa, 0x30, 0, 0x500, 0, 1])), 'found');
    assert.equal(await run('DPA_Search', [dpa, 0x40, 0, 0x500, 0, 1]), -1, 'not there');
    assert.equal(await run('DPA_Search', [dpa, 0x40, 0, 0x500, 0, 1 | 4]), 4, 'where it would go');
    assert.equal(await run('DPA_Search', [dpa, 0x10, 2, 0x500, 0, 0]), -1,
        'a linear search from iStart');
});

test('a merge intersects and unites, telling the program each step', async()=>{
    const { run, callbacks } = machine();
    callbacks.set(0x500, (a, b)=>a - b);
    const told = [0, 0, 0, 0];
    callbacks.set(0x600, (op, p1, p2)=>{
        told[op]++;
        return op === 1 ? p2 + 1 : p1;
    });
    const dest = run('DPA_Create', [0]);
    const source = run('DPA_Create', [0]);
    [6, 5, 4, 3, 2, 1].forEach(v=>run('DPA_InsertPtr', [dest, 0x7fffffff, v]));
    [1, 3, 5].forEach(v=>run('DPA_InsertPtr', [source, 0x7fffffff, v]));
    assert.equal(await run('DPA_Merge', [dest, source, 8, 0x500, 0x600, 0]), 1);
    assert.deepEqual([0, 1, 2].map(i=>run('DPA_GetPtr', [dest, i])), [2, 4, 6]);
    assert.equal(run('DPA_GetPtr', [dest, 3]), 0);
    assert.deepEqual(told, [0, 3, 3, 0], 'three merged, three deleted');

    told.fill(0);
    run('DPA_DeleteAllPtrs', [dest]);
    [2, 4, 6].forEach(v=>run('DPA_InsertPtr', [dest, 0x7fffffff, v]));
    assert.equal(await run('DPA_Merge', [dest, source, 4 | 1, 0x500, 0x600, 0]), 1);
    assert.deepEqual([0, 1, 2, 3, 4, 5].map(i=>run('DPA_GetPtr', [dest, i])), [1, 2, 3, 4, 5, 6]);
    assert.deepEqual(told, [0, 0, 0, 3], 'three inserted');
});

test('an enumeration reads the array again after each callback, and stops at zero', async()=>{
    const { run, callbacks } = machine();
    const dpa = run('DPA_Create', [0]);
    [1, 2, 3, 4].forEach(v=>run('DPA_InsertPtr', [dpa, 0x7fffffff, v]));
    /** @type {number[]} */
    const seen = [];
    callbacks.set(0x700, (item, data)=>{
        seen.push(item);
        run('DPA_SetPtr', [data, seen.length - 1, 7]);
        return item === 3 ? 0 : 1;
    });
    await run('DPA_EnumCallback', [dpa, 0x700, dpa]);
    assert.deepEqual(seen, [1, 2, 3]);
    assert.deepEqual([0, 1, 2, 3].map(i=>run('DPA_GetPtr', [dpa, i])), [7, 7, 7, 4]);
});

test('a DSA copies its items in and out', ()=>{
    const { run, memory, allocate } = machine();
    const dsa = run('DSA_Create', [6, 2]);
    const item = allocate(6);
    for (const [index, byte] of [[0, 0xa], [0, 0xb], [5, 0xc]])
    {
        memory.fill(byte, item, item + 6);
        run('DSA_InsertItem', [dsa, index, item]);
    }
    const out = allocate(6);
    assert.equal(run('DSA_GetItem', [dsa, 1, out]), 1);
    assert.equal(memory[out], 0xa);
    assert.equal(memory[run('DSA_GetItemPtr', [dsa, 2])], 0xc, 'past the end appended');
    assert.equal(run('DSA_DeleteItem', [dsa, 0]), 1);
    assert.equal(memory[run('DSA_GetItemPtr', [dsa, 0])], 0xa);
    assert.equal(run('DSA_GetItemPtr', [dsa, 2]), 0);
    assert.equal(run('DSA_Destroy', [dsa]), 1);
});

test('the allocator and the string slots, by number alone', ()=>{
    const { run, memory, view, allocate } = machine();
    const block = run('#71', [1]);
    assert.equal(run('#74', [block]), 1);
    const grown = run('#72', [block, 2]);
    assert.equal(run('#74', [grown]), 2);
    assert.equal(run('#73', [grown]), 1);
    assert.equal(run('#73', [0]), 1, 'NULL is nothing to free');

    const source = allocate(32);
    memory.set(new TextEncoder().encode('Just a source\0'), source);
    const dest = allocate(32);
    assert.equal(run('#233', [source, 0, 0]), 14, 'its length with the terminator');
    assert.equal(run('#233', [source, dest, 5]), 5, 'what fitted, terminator counted');
    assert.equal(new TextDecoder().decode(memory.slice(dest, dest + 5)), 'Just\0');
    assert.equal(run('#233', [0, dest, 5]), 0);
    assert.equal(memory[dest], 0);

    const slot = allocate(4);
    assert.equal(run('#234', [slot, source]), 1);
    const copy = view.getUint32(slot, true);
    assert.equal(new TextDecoder().decode(memory.slice(copy, copy + 13)), 'Just a source');
    assert.equal(run('#234', [slot, 0]), 1);
    assert.equal(view.getUint32(slot, true), 0, 'NULL frees the copy');
    assert.equal(DATA_ORDINALS[71], '#71');
    assert.equal(DATA_ORDINALS[328], 'DPA_Create');
});

test('a 64-bit process\'s DPA and DSA are the x86-64 layout, a pointer past 4 GiB kept whole', ()=>{
    const { run, view } = machine(8);
    const dpa = run('DPA_Create', [0]);
    const far = 0x1_4000_2000;
    assert.equal(run('DPA_InsertPtr', [dpa, 0, 0x30]), 0);
    assert.equal(run('DPA_InsertPtr', [dpa, 1, far]), 1);
    // count, pad, the block at 8, the heap at 16, the room at 24, the growth at 28.
    assert.equal(view.getInt32(dpa, true), 2);
    const block = view.getUint32(dpa + 8, true);
    assert.equal(view.getUint32(dpa + 16, true), 0x77, 'the heap a pointer of its own');
    assert.equal(view.getInt32(dpa + 28, true), 8, 'the growth after the room');
    assert.deepEqual([0, 8].map(at=>view.getUint32(block + at, true)
        + view.getUint32(block + at + 4, true) * 2 ** 32), [0x30, far]);
    assert.equal(run('DPA_GetPtr', [dpa, 1]), far);
    assert.equal(run('DPA_GetPtrIndex', [dpa, far]), 1);
    const dsa = run('DSA_Create', [12, 4]);
    assert.equal(view.getInt32(dsa + 20, true), 12, 'the item size after the room');
    assert.equal(view.getInt32(dsa + 24, true), 4, 'and the growth after it');
});

test('a 64-bit process\'s arrays, items and callbacks past 4 GiB are reached whole', async()=>{
    const { guest } = recordingGuest({ pointerSize: 8 });
    let next = 0x3_0000_0000;
    const [COMPARE, FIRST] = [0x1_4000_1000, 0x2_0000_0000];
    /** @type {number[]} */
    const entries = [];
    const kernel32 = /** @type {Record<string, (args: number[]) => number>} */ ({
        GetProcessHeap: ()=>0x77,
        HeapAlloc: ([, , bytes])=>(next += bytes + 16) - bytes - 16,
        HeapFree: ()=>1,
    });
    const functions = /** @type {Record<string, { handler: (args: number[]) => any }>} */ (
        createDataStructureFunctions({ guest, kernel32: name=>kernel32[name],
            call: (entry, [a, b])=>{
                entries.push(entry);
                return Number(a) - Number(b);
            } }));
    const run = (/** @type {string} */ name, /** @type {number[]} */ ...args)=>
        functions[name].handler(args);
    const dpa = run('DPA_Create', 0);
    [3, 1, 2].forEach((item, index)=>assert.equal(run('DPA_InsertPtr', dpa, index, FIRST + item),
        index));
    assert.equal(await run('DPA_Sort', dpa, COMPARE, 0), 1);
    assert.deepEqual([0, 1, 2].map(index=>run('DPA_GetPtr', dpa, index) - FIRST), [1, 2, 3]);
    assert.deepEqual([...new Set(entries)], [COMPARE]);
    assert.equal(run('DPA_DeletePtr', dpa, 0), FIRST + 1);
    assert.equal(guest.u32(dpa), 2);
});

for (const width of /** @type {const} */ ([4, 8]))
{
    test(`a context past 2 GiB reaches its callback unsigned, at ${width * 8} bits`, async()=>{
        const callExport = callExportAt(width);
        const { f, callbacks } = machine(width);
        const fns = /** @type {Record<string, any>} */ (f);
        const CONTEXT = 0xdeadbeef;
        /** @type {[string, number][]} */
        const told = [];
        callbacks.set(0x700, (item, context)=>(told.push(['item', context]), 1));
        callbacks.set(0x710, (a, b, context)=>(told.push(['compare', context]), a - b));
        const dpa = fns.DPA_Create.handler([0]);
        [2, 1].forEach((item, at)=>fns.DPA_InsertPtr.handler([dpa, at, item]));
        // As a dword of either sign, which is how a 32-bit stack or a guest's register has it.
        for (const context of [CONTEXT, CONTEXT | 0])
        {
            told.length = 0;
            await callExport(fns.DPA_EnumCallback, [dpa, 0x700, context]);
            await callExport(fns.DPA_DestroyCallback, [fns.DPA_Clone.handler([dpa, 0]), 0x700,
                context]);
            assert.deepEqual(told, Array.from({ length: 4 }, ()=>['item', CONTEXT]));
        }
        told.length = 0;
        // An LPARAM is a number by its sign: what the program passed is what comes back.
        await callExport(fns.DPA_Sort, [dpa, 0x710, width === 8 ? CONTEXT : CONTEXT | 0]);
        assert.deepEqual(told.map(([, context])=>width === 8 ? context : context >>> 0),
            told.map(()=>CONTEXT));
        assert.ok(told.length > 0);
    });
}
