/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Long mode's windows: 4 GiB in one memory, 8 and 16 GiB with RAM in a memory64 of its own. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ownLayout, pagesFor, pageFlagsAt, codeRangesAt,
    executorLayout, sharedLayout, stateBlockSize, windowBits,
    PAGE, LOW_STATE, tablesSize } from './layout.js';

const GiB = 2 ** 30;

// A process's own range of a memory whose RAM is not only its own (`roadmap/one-machine-
// buffer.md`, one RAM for the run): its state page and tables past the RAM, nothing of
// the engine's in the guest's space.
test('a state page past the RAM: every state field from it, the tables a page past it', ()=>{
    const ramSize = 512 << 20;
    const stateAt = ramSize + 3 * PAGE;
    const low = /** @type {Record<string, any>} */ (ownLayout({ ramSize, ramBase: 0,
        processors: 2 }));
    const layout = /** @type {Record<string, any>} */ (ownLayout({ ramSize, ramBase: 0,
        processors: 2, stateAt }));
    assert.equal(layout.regs, stateAt);
    for (const field of ['eip', 'eflags', 'x87', 'xmm', 'nanFirst', 'interrupt', 'lockWord',
        'epoch'])
    {
        assert.equal(layout[field] - stateAt, low[field] - LOW_STATE, field);
    }
    assert.equal(layout.tables, stateAt + PAGE);
    assert.notEqual(layout.id, low.id, 'a translation for one is no translation for the other');
    assert.throws(()=>ownLayout({ ramSize, ramBase: 0, stateAt: ramSize - PAGE }), /past the RAM/);
    assert.throws(()=>ownLayout({ ramSize, stateAt }), /RAM is at 0/);
    assert.throws(()=>ownLayout({ ramSize, ramBase: 0, bits: 64, stateAt }), /32-bit/);
    assert.throws(()=>ownLayout({ ramSize, ramBase: 0, tablesAt: PAGE * 32, ramFloor: 1 << 27,
        stateAt }), /does not grow/);
});

test('4 GiB stays the one-memory layout it was', ()=>{
    const layout = ownLayout({ ramSize: GiB, ramBase: 0, bits: 64 });
    assert.equal(layout.window, undefined);
    assert.equal(layout.ramMemory, undefined);
    assert.equal(layout.tables, GiB);
    assert.equal(windowBits(layout), 32);
});

for (const window of [8 * GiB, 16 * GiB])
{
    test(`a ${window / GiB} GiB window: RAM in memory 1, state and tables in memory 0`, ()=>{
        const layout = ownLayout({ ramSize: window - 4096, ramBase: 0, bits: 64, window });
        const long = ownLayout({ ramSize: GiB, ramBase: 0, bits: 64 });
        assert.equal(layout.ramMemory, 1);
        assert.equal(layout.ramBase, 0);
        assert.equal(layout.window, window);
        assert.equal(windowBits(layout), Math.log2(window));
        assert.equal(layout.regs, LOW_STATE, 'the state block where the long layout has it');
        for (const field of ['eip', 'eflags', 'xmm', 'fsBase', 'gsBase', 'flagRecord', 'nanFirst'])
        {
            assert.equal(/** @type {any} */ (layout)[field], /** @type {any} */ (long)[field], field);
        }
        assert.equal(pageFlagsAt(layout), PAGE);
        assert.equal(codeRangesAt(layout), PAGE + window / 4096, 'a flag byte per page');
        assert.equal(layout.staleSpan, PAGE + window / 4096 * 3, 'two granule bytes per page');
        assert.equal(layout.tables, layout.staleSpan + PAGE);
        assert.equal(pagesFor(layout, tablesSize(layout)),
            Math.ceil((layout.tables + tablesSize(layout)) / PAGE), 'memory 0 holds no RAM');
        assert.equal(sharedLayout(layout).pageFlags, PAGE, 'the process\'s flags shared');
        assert.notEqual(layout.id, ownLayout({ ramSize: GiB, ramBase: 0, bits: 64,
            window: window === 8 * GiB ? 16 * GiB : 8 * GiB }).id);
    });
}

test('a wide window is long mode\'s, of 8 or 16 GiB, its last page never RAM', ()=>{
    assert.throws(()=>ownLayout({ ramSize: GiB, window: 8 * GiB }), /long mode's 4, 8 or 16/);
    assert.throws(()=>ownLayout({ ramSize: GiB, bits: 64, window: 12 * GiB }), /4, 8 or 16/);
    assert.throws(()=>ownLayout({ ramSize: 8 * GiB, ramBase: 0, bits: 64, window: 8 * GiB }),
        RangeError);
});


for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`stack bounds belong to the thread state in the ${bits}-bit table layout`, ()=>{
        const own = ownLayout({ ramSize: 1 << 20, bits, processors: 2 });
        const base = pagesFor(own, tablesSize(own)) * PAGE;
        const second = executorLayout(own, base, 1);
        const shared = sharedLayout(own);
        for (const field of /** @type {const} */ (['stackLo', 'stackHi']))
        {
            const offset = own[field];
            assert.ok(typeof offset === 'number' && offset >= own.regs
                && offset + 4 <= own.regs + stateBlockSize(own));
            assert.equal(second[field], offset + base);
            assert.equal(shared[field], offset);
        }
        assert.notEqual(own.stackLo, own.stackHi);
    });
}
