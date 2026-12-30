/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
    blocksIn, cellAtoms, classesIn, heapOf, machineOf, structuresOf,
} from './webkit-heaps.mjs';

const PAGE = 4096;
const HEAP = 0x7f1000000000;
const HANDLES = 0x7f1800000000;
const MACHINE = 0x7f2000000000;
const STRUCTURE = 0x7f3000001000;
const LIBRARY = 0x7f4000000000;

/** @param {Uint32Array} words @param {number} at @param {number} value */
const put = (words, at, value)=>{
    words[at * 2] = value % 2 ** 32;
    words[at * 2 + 1] = Math.floor(value / 2 ** 32);
};

/**
 * A block of four-atom cells: the atoms marked at `cycle`, those new since, and the cells
 * that name `STRUCTURE`.
 *
 * @param {{ machine?: number, cycle?: number, marked?: number[], fresh?: number[],
 *     cells?: number[] }} what
 */
function block({ machine = MACHINE, cycle = 2, marked = [], fresh = [], cells = [] }){
    const words = new Uint32Array(PAGE);
    put(words, 0, HEAP);
    put(words, 1, machine);
    words[7] = 0xffc10008;
    words[8] = cycle;
    for (const [from, atoms] of /** @type {[number, number[]][]} */ ([[5, marked], [21, fresh]]))
    {
        for (const atom of atoms)
        {
            words[from * 2 + (atom >> 5)] |= 1 << (atom & 31);
        }
    }
    for (const atom of cells)
    {
        words[atom * 4] = STRUCTURE % 2 ** 32;
    }
    return words;
}

const classes = new Map([[STRUCTURE % 2 ** 32, 'JSArrowFunction']]);

test('a heap counts what the last collection marked and what is new, by class', ()=>{
    const heap = heapOf([
        { words: block({ marked: [20, 24, 28], fresh: [32], cells: [20, 24, 32, 36] }), pages: 4 },
        // Of an older collection: its marks are over, its cells left.
        { words: block({ cycle: 1, marked: [20, 24], cells: [20, 24] }), pages: 1 },
        { words: block({}), pages: 4 },
    ], classes);
    assert.deepEqual({ ...heap, byClass: [...heap.byClass] }, {
        blocks: 3, resident: 9 * PAGE, fields: 64, untold: 16384,
        byClass: [['JSArrowFunction', { bytes: 3 * 64, count: 3, left: 3 * 64 }]] });
});

test('16 KB that are no block have no machine', ()=>{
    assert.equal(machineOf(block({})), MACHINE);
    assert.equal(machineOf(new Uint32Array(PAGE)), null);
    assert.equal(machineOf(block({ machine: MACHINE + 8 })), null,
        'a machine lies at sixteen bytes');
    assert.equal(machineOf(block({ cycle: 0 })), MACHINE,
        'made since the last full collection: no cell of it was marked ever');
    const small = block({});
    small[7] = 0xfc190008;
    assert.equal(machineOf(small), MACHINE, 'a block of the smallest cells');
    small[7] = 0x00100008;
    assert.equal(machineOf(small), null, 'the count of marks begins below zero');
    assert.equal(machineOf(block({ cycle: 340 })), MACHINE, 'a heap collected often is one still');
    // Under Malloc=1 the system's allocator places it: low, and at any sixteen bytes.
    assert.equal(machineOf(block({ machine: 0x55d0c0a81010 })), 0x55d0c0a81010);
});

test('blocks go to their machines, with the pages of each that are there', ()=>{
    const pages = new Map();
    const lay = (/** @type {number} */ at, /** @type {Uint32Array} */ words,
        /** @type {number} */ count)=>Array.from({ length: count }, (_, page)=>
        pages.set(at + page * PAGE, words.slice(page * 1024, (page + 1) * 1024)));
    // The handles, one page of them for all: each names its block.
    const handles = new Uint32Array(PAGE);
    [0, 4, 8, 13].forEach((page, index)=>put(handles, index * 12 + 3, HEAP + page * PAGE));
    lay(HANDLES, handles, 1);
    const held = (/** @type {number} */ index, /** @type {number} */ machine = MACHINE)=>{
        const words = block({ machine });
        put(words, 0, HANDLES + index * 96);
        return words;
    };
    lay(HEAP, held(0), 4);
    lay(HEAP + 4 * PAGE, held(1, MACHINE + PAGE), 2);
    lay(HEAP + 8 * PAGE, held(2), 1);
    lay(HEAP + 13 * PAGE, held(3), 1);
    // Given back to the allocator, its bytes as they were.
    lay(HEAP + 16 * PAGE, held(5), 4);
    assert.deepEqual([...blocksIn(pages)].map(([machine, all])=>
        [machine, all.map(one=>one.pages)]), [[MACHINE, [4, 1]], [MACHINE + PAGE, [2]]]);
});

test('a structure is found by the class it names, and the class by the symbols', ()=>{
    const infos = classesIn('0000000001e5f9a8 b JSC::JSArrowFunction::s_info\n'
        + '0000000001e5f9b0 b JSC::JSArrowFunction::other\n', LIBRARY);
    assert.deepEqual([...infos], [[LIBRARY + 0x1e5f9a8, 'JSArrowFunction']]);
    const words = new Uint32Array(PAGE / 4);
    put(words, 80 / 8, LIBRARY + 0x1e5f9a8);
    // Eight bytes off a structure's place: something else that points at the class.
    put(words, (2048 + 88) / 8, LIBRARY + 0x1e5f9a8);
    assert.deepEqual([...structuresOf([[STRUCTURE, words]], infos)], [...classes]);
});

test('a cell\'s size is the least step met more than by chance', ()=>{
    assert.equal(cellAtoms([20]), null);
    assert.equal(cellAtoms([20, 24, 32, 36]), 4);
    assert.equal(cellAtoms([...Array.from({ length: 30 }, (_, i)=>20 + i * 6), 195]), 6);
});

test('without a tab it says so and fails, and gives no figure', ()=>{
    for (const args of [[], ['--pid', String(process.pid)]])
    {
        const { stdout, stderr, status } = spawnSync(process.execPath,
            [fileURLToPath(new URL('./webkit-heaps.mjs', import.meta.url)), ...args],
            { encoding: 'utf8' });
        assert.equal(status, 1);
        assert.match(stderr, /^not measured: /);
        assert.equal(stdout, '');
    }
});
