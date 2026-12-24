/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KINDS, causesOf, compareRows, cutsOf } from './region-pairs.mjs';

/** @typedef {import('./region-pairs.mjs').Row} Row */

/** Blocks of 16 bytes at each address. @param {number[]} blocks @param {Partial<Row>} [more] */
const row = (blocks, more = {})=>/** @type {Row} */ ({ entry: blocks[0], hash: blocks.join(),
    top: -1, form: '', wasm: 100, module: null, cutFrom: null,
    spans: blocks.flatMap(at=>[at, at + 16]), targets: [], stops: [], bases: [], ...more });

test('each of the later\'s regions is of one kind, by the first\'s regions nearest it', ()=>{
    const first = [row([0x100, 0x110], { module: 'm' }), row([0x200, 0x210]),
        row([0x300, 0x310, 0x320]), row([0x400]), row([0x500, 0x510]), row([0x600])];
    const later = {
        shared: row([0x100, 0x110], { module: 'm' }),
        cut: row([0x600], { cutFrom: 'm' }),
        twin: row([0x200, 0x210]),
        entry: row([0x300, 0x310], { stops: [0x320] }),
        inside: row([0x310, 0x320]),
        around: row([0x3f0, 0x400]),
        meets: row([0x4f0, 0x510]),
        alone: row([0x900]),
    };
    const { kinds, why, total, copied } = compareRows(first, Object.values(later));
    assert.deepEqual(Object.keys(later).sort(), [...KINDS].sort(), 'every kind has a case');
    assert.deepEqual(Object.fromEntries(KINDS.map(kind=>[kind, kinds[kind]])), {
        shared: { regions: 1, guest: 32, wasm: 100, common: 32 },
        cut: { regions: 1, guest: 16, wasm: 100, common: 16 },
        twin: { regions: 1, guest: 32, wasm: 100, common: 32 },
        entry: { regions: 1, guest: 32, wasm: 100, common: 32 },
        inside: { regions: 1, guest: 32, wasm: 100, common: 32 },
        around: { regions: 1, guest: 32, wasm: 100, common: 16 },
        meets: { regions: 1, guest: 32, wasm: 100, common: 16 },
        alone: { regions: 1, guest: 16, wasm: 100, common: 0 },
    });
    // 0x320 is a block of another region of the later's: held there.
    assert.deepEqual(why, { held: { regions: 1, guest: 32, wasm: 100, common: 32 } });
    assert.deepEqual([total.first.regions, total.later.regions, total.later.wasm], [6, 8, 800]);
    assert.equal(copied, 600, 'five whole, two by half');
});

test('one entry, two regions: every cause that differs is named, a stop by who held its code',
    ()=>{
        const held = (/** @type {number} */ address)=>address === 0x320;
        const none = ()=>false;
        const plain = row([0x300, 0x310]);
        /** @param {Partial<Row>} more @param {string[]} causes */
        const differs = (more, causes)=>{
            assert.deepEqual(causesOf(row([0x300, 0x310], more), plain, [held, none]), causes);
            assert.deepEqual(causesOf(plain, row([0x300, 0x310], more), [none, held]), causes);
        };
        differs({ top: 3 }, ['top']);
        differs({ form: 'loose' }, ['form']);
        differs({ targets: [[0x308, [0x700]]] }, ['calls']);
        differs({ stops: [0x320] }, ['held']);
        differs({ stops: [0x330] }, ['ran']);
        differs({ stops: [0x320, 0x330] }, ['held', 'ran']);
        differs({ bases: [[0x300, 4]] }, ['bases']);
        differs({ hash: 'other' }, ['code']);
        differs({ top: 3, stops: [0x330] }, ['top', 'ran']);
    });

test('another form of the same entry is no twin, and the nearest of several is compared', ()=>{
    const first = [row([0x300]), row([0x300, 0x310, 0x320], { form: 'wide' })];
    const later = [row([0x300, 0x310, 0x320], { form: 'narrow' })];
    const { kinds, why } = compareRows(first, later);
    assert.equal(kinds.entry.regions, 1);
    assert.deepEqual(Object.keys(why), ['form']);
});

test('what each executor cut out is told by who else runs the module it came from, whole', ()=>{
    const cuts = cutsOf(new Map([
        [0, [row([0x100], { module: 'a' }), row([0x200], { module: 'a' }),
            row([0x300], { module: 'b' }), row([0x400], { cutFrom: 'c' })]],
        [1, [row([0x100], { cutFrom: 'a' }), row([0x200], { module: 'a' }),
            row([0x300], { cutFrom: 'b', wasm: 30 }), row([0x400], { cutFrom: 'd', wasm: 7 }),
            row([0x500])]],
        [2, [row([0x400], { module: 'c', wasm: 40 }), row([0x100], { module: 'a', wasm: 250 })]],
    ]));
    assert.deepEqual(cuts, [
        { index: 0, own: { regions: 4, wasm: 400 }, all: { regions: 1, wasm: 100 },
            live: { regions: 1, wasm: 100 }, twice: { regions: 0, wasm: 0 }, modules: 1,
            whole: 40 },
        // Of a the most another runs is counted; d nobody runs any more.
        { index: 1, own: { regions: 5, wasm: 337 }, all: { regions: 3, wasm: 137 },
            live: { regions: 2, wasm: 130 }, twice: { regions: 1, wasm: 100 }, modules: 2,
            whole: 350 },
        { index: 2, own: { regions: 2, wasm: 290 }, all: { regions: 0, wasm: 0 },
            live: { regions: 0, wasm: 0 }, twice: { regions: 0, wasm: 0 }, modules: 0, whole: 0 },
    ]);
});
