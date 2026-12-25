/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accountedOf, sectionOf, tabAccount, tabLines } from './tab-account.mjs';

const MB = 1 << 20;
/** @type {import('./tab-account.mjs').TabHeld} */
const HELD = { length: 300 * MB, touchedPages: 40 * 16, freePages: 16, programPages: 10 * 16,
    cache: { placed: 12 * MB, segments: 14 * MB, index: MB }, places: 30 * MB,
    byName: { 'drawing side, textures': 8 * MB, 'program\'s side, glyphs': MB },
    wasm: { held: 5 * MB, adopted: MB }, d3d10: null,
    gpu: { live: { count: 3, bytes: 6 * MB }, holders: { buffer: { count: 3, bytes: 6 * MB } } } };
const HEAPS = [{ thread: 'engine\'s thread', modules: new Map([
    ['/sandbox/src/layers/win32/kernel32/heap.js', { code: 2 * MB, data: MB }],
    ['/sandbox/src/layers/win32/kernel32/files.js', { code: MB, data: 0 }],
    ['(none)', { code: MB, data: 2 * MB }]]) }];
/** @param {[string, number][]} owners @returns {import('./memory-dump.mjs').Accounting} */
const process = owners=>({ footprint: 200 * MB, isolates: [], collected: null,
    owners: owners.map(([owner, mb])=>({ owner, bytes: mb * MB, how: 'measured' })) });
const OWNERS = /** @type {[string, number][]} */ ([['wasm memory: b', 40],
    ['V8 heaps but code (old)', 50], ['JS code (V8 code space)', 10], ['wasm code (x)', 20],
    ['Blink partitions (buffers), live', 25], ['Blink partitions, allocator overhead', 5],
    ['malloc, live', 15], ['malloc, allocator overhead (free)', 5], ['Oilpan (Blink GC)', 8]]);
const usage = (/** @type {number} */ mb)=>({ usedSize: mb * MB, totalSize: mb * MB,
    backingStorageSize: 10 * MB });
const ISOLATES = [{ label: 'worker', before: usage(20), after: usage(12) }];

test('the parts of a tab add up to it, each part\'s parts to the part, the rest the last', ()=>{
    const account = tabAccount(process(OWNERS), HELD, HEAPS, 'b', ISOLATES);
    const total = (/** @type {{ bytes: number }[]} */ rows)=>
        rows.reduce((all, row)=>all + row.bytes, 0);
    assert.equal(total(account.rows), 200 * MB);
    const nested = account.rows.filter(row=>row.of);
    assert.equal(nested.length, 2);
    nested.forEach(row=>assert.equal(total(row.of ?? []), row.bytes, row.name));
    const [bottle, v8] = nested.map(({ of })=>Object.fromEntries((of ?? []).map(row=>
        [row.name.replace(/;.*/, ''), row.bytes / MB])));
    assert.deepEqual(bottle, { 'the program\'s pages': 10, 'cache: drawing side, textures': 8,
        'cache: program\'s side, glyphs': 1, 'cache: placed, no name of a layer\'s': 3,
        'cache: its segments\' room and index': 3, 'pages free, touched before': 1,
        'places (links, rings, tables': 14, 'not named in the bottle': 0 });
    assert.deepEqual(v8, { 'heap of the engine\'s thread': 7, 'heaps of the other threads': 5,
        'garbage, gone once collected': 8, 'free room in the heaps': 40 });
    // malloc's 15 but for the modules' 5, the partitions' 15 that are no buffers, and 22 of no
    // owner at all.
    assert.equal(account.unnamed, 47 * MB);
});

test('where no map was read the bottle is counted by its touched pages, and the rest says so', ()=>{
    const allocators = /** @type {[string, number][]} */ ([['malloc', 20],
        ['malloc/allocated_objects', 15], ['partition_alloc', 30],
        ['partition_alloc/allocated_objects', 25], ['blink_gc', 8], ['v8/main/heap', 60]])
        .map(([name, mb])=>({ name, size: mb * MB, effective: mb * MB }));
    const accounted = accountedOf({ pid: 1, name: 'Renderer', footprint: 200 * MB, allocators,
        system: 'not measured', accounted: null });
    const { rows } = tabAccount(accounted, HELD, HEAPS, 'b', []);
    assert.deepEqual([rows[0].name, rows[0].bytes],
        ['the bottle (by its own count of pages)', 40 * MB]);
    assert.match(rows.at(-1)?.name ?? '', /the compiled wasm among it/);
    assert.equal(rows.at(-1)?.bytes, 42 * MB);
});

test('allocators that count more than the pages hold are said, and hide nothing unnamed', ()=>{
    const owners = OWNERS.map(([name, mb])=>/** @type {[string, number]} */ (
        [name, name.startsWith('V8') ? 90 : mb]));
    const account = tabAccount(process(owners), HELD, HEAPS, 'b', ISOLATES);
    assert.equal(account.rows.at(-1)?.name, 'the allocators count more than the pages hold');
    assert.equal(account.unnamed, 25 * MB);
    const lines = tabLines(account, { ...HELD, gpu: null, wasm: null }, null);
    assert.equal(lines.filter(line=>line.includes('not measured')).length, 3);
});

test('a module is its section\'s, however its path is written', ()=>{
    assert.deepEqual(['/sandbox/src/layers/win32/kernel32/heap.js', 'src/app.js',
        '/sandbox/src/layers/cpu/internal/x.js', '../cork/src/emit/a.js',
        '/x/cellar/src/link.js'].map(sectionOf),
    ['layers/win32/kernel32', 'app.js', 'layers/cpu', 'cork', 'cellar']);
});
