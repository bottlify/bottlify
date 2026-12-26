/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Long mode's spaces: 4 GiB, and 8 to 64 GiB through the frame table (`spaceLayout`). */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { ownLayout, pagesFor, pageFlagsAt, codeRangesAt,
    executorLayout, sharedLayout, stateBlockSize, spaceBits, mmuAt, mmuBytes, nullFrameOf,
    PAGE, LOW_STATE, PLACES, layoutId, placesHash, tablesSize, frameRuns } from './layout.js';
import { cacheKeys } from './cache.js';
import { FRAME_CHECK, FRAME_OUT } from '@bottlify/cellar';

const GiB = 2 ** 30;

// A process's own range of a memory whose RAM is not only its own (`roadmap/one-machine-
// buffer.md`, one RAM for the run): its state page and tables past the RAM, nothing of
// the engine's in the guest's space.
test('a state page where the host puts it: every state field from it, the tables past it', ()=>{
    const ramSize = 512 << 20;
    const stateAt = ramSize + 3 * PAGE;
    const low = /** @type {Record<string, any>} */ (ownLayout({ ramSize, ramBase: 0,
        processors: 2 }));
    const layout = /** @type {Record<string, any>} */ (ownLayout({ ramSize, ramBase: 0,
        processors: 2, stateAt }));
    assert.equal(layout.regs, stateAt);
    for (const field of ['eip', 'eflags', 'x87', 'xmm', 'nanFirst', 'interrupt', 'lockWord'])
    {
        assert.equal(layout[field] - stateAt, low[field] - LOW_STATE, field);
    }
    assert.equal(layout.tables, stateAt + PAGE);
    assert.notEqual(layout.id, low.id, 'a translation for one is no translation for the other');
    assert.throws(()=>ownLayout({ ramSize, ramBase: 0, stateAt: PAGE + 8 }), /not a page/);
    assert.throws(()=>ownLayout({ ramSize, stateAt }), /RAM is at 0/);
    assert.throws(()=>ownLayout({ ramSize, ramBase: 0, bits: 64, stateAt }), /a space's/);
});

test('4 GiB stays the layout it was', ()=>{
    const layout = ownLayout({ ramSize: GiB, ramBase: 0, bits: 64 });
    assert.equal(layout.space, undefined);
    assert.equal(layout.tables, GiB);
    assert.equal(spaceBits(layout), 32);
    assert.equal(mmuBytes(layout), 1 << 18);
});

for (const space of [8 * GiB, 64 * GiB])
{
    test(`a ${space / GiB} GiB space: its flags, granules and frame table sized for it`, ()=>{
        const layout = ownLayout({ ramSize: GiB, ramBase: 0, bits: 64, space });
        const long = ownLayout({ ramSize: GiB, ramBase: 0, bits: 64 });
        assert.equal(layout.ramBase, 0);
        assert.equal(layout.space, space);
        assert.equal(spaceBits(layout), Math.log2(space));
        assert.equal(layout.regs, LOW_STATE, 'the state block where the long layout has it');
        for (const field of ['eip', 'eflags', 'xmm', 'fsBase', 'gsBase', 'flagRecord', 'nanFirst'])
        {
            assert.equal(/** @type {any} */ (layout)[field], /** @type {any} */ (long)[field], field);
        }
        assert.equal(pageFlagsAt(layout), PAGE);
        assert.equal(codeRangesAt(layout), PAGE + space / 4096, 'a flag byte per page');
        assert.equal(layout.staleSpan, PAGE + space / 4096 * 3, 'two granule bytes per page');
        assert.equal(mmuAt(layout), layout.staleSpan + PAGE, 'past the stale span\'s page');
        assert.equal(mmuBytes(layout), space / 2 ** 14, 'a dword per 64 KiB frame');
        assert.equal(nullFrameOf(layout), mmuAt(layout) + mmuBytes(layout), 'past the table');
        assert.equal(layout.tables, nullFrameOf(layout) + PAGE, 'past the null frame');
        assert.equal(sharedLayout(layout).pageFlags, PAGE, 'the process\'s flags shared');
        assert.notEqual(layout.id, ownLayout({ ramSize: GiB, ramBase: 0, bits: 64,
            space: space === 8 * GiB ? 16 * GiB : 8 * GiB }).id);
    });
}

test('a space\'s range from its state page: every table in it, placed from there', ()=>{
    const stateAt = 64 * PAGE;
    const layout = ownLayout({ ramSize: GiB, ramBase: 0, bits: 64, space: 16 * GiB, stateAt });
    const low = ownLayout({ ramSize: GiB, ramBase: 0, bits: 64, space: 16 * GiB });
    assert.equal(layout.regs, stateAt);
    assert.equal(layout.place, stateAt);
    for (const field of ['pageFlags', 'codeRanges', 'staleSpan', 'mmu', 'tables'])
    {
        assert.equal(/** @type {any} */ (layout)[field] - stateAt, /** @type {any} */ (low)[field],
            field);
    }
});

test('a space is long mode\'s, a power of two from 8 to 64 GiB', ()=>{
    assert.throws(()=>ownLayout({ ramSize: GiB, space: 8 * GiB }), /4 GiB to 64 GiB/);
    assert.throws(()=>ownLayout({ ramSize: GiB, bits: 64, space: 12 * GiB }), /4 GiB to 64 GiB/);
    assert.throws(()=>ownLayout({ ramSize: GiB, bits: 64, space: 128 * GiB }), /4 GiB to 64 GiB/);
    assert.throws(()=>ownLayout({ ramSize: 16 * GiB, ramBase: 0, bits: 64, space: 8 * GiB }),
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

test('frameRuns counts the runs of frames with one delta, the frames away and the unmapped', ()=>{
    const layout = ownLayout({ ramSize: 1 << 20, hashSlots: 1 << 16 });
    const memory = new WebAssembly.Memory({ initial: pagesFor(layout, tablesSize(layout)) });
    const table = new Uint32Array(memory.buffer, mmuAt(layout), mmuBytes(layout) / 4);
    const nullFrame = nullFrameOf(layout);
    const delta = (/** @type {number} */ frame, /** @type {number} */ to)=>(to - frame * 0x10000) >>> 0;
    // Unmapped: the null frame with CHECK. Frames 0-3 one run, 4 paged out, 5-6 another run
    // (5 one delta, 6 the same), 7 a third delta.
    table.fill(0);
    for (let frame = 0; frame < table.length; frame++)
    {
        table[frame] = (delta(frame, nullFrame) | FRAME_CHECK) >>> 0;
    }
    for (let frame = 0; frame < 4; frame++)
    {
        table[frame] = delta(0, 0x200000);
    }
    table[4] = (delta(0, 0x200000) | FRAME_CHECK | FRAME_OUT) >>> 0;
    table[5] = delta(0, 0x300000);
    table[6] = delta(0, 0x300000);
    table[7] = delta(0, 0x400000);
    const mixed = frameRuns(memory, { ...layout, ramSize: 4 << 20 },
        frame=>frame < 2 ? 'own' : frame < 4 ? 'lent' : 'shared');
    assert.equal(mixed.runs, 3);
    assert.deepEqual(mixed.kinds, { own: [2, 1], lent: [2, 1], shared: [2, 1],
        unknown: [0, 0], past: [1, 1], null: [table.length - 8, 1] });
    const runs = frameRuns(memory, layout);
    assert.deepEqual({ ...runs, largest: runs.largest.map(one=>one.frames) },
        { mapped: 7, away: 1, runs: 3, deltas: 3, largest: [4, 2, 1],
            kinds: { own: [0, 0], lent: [0, 0], shared: [0, 0], unknown: [0, 0],
                past: [7, 3], null: [table.length - 8, 1] }, home: undefined });
    // In one run a guest address has its home as far from the run's start as from zero.
    assert.equal(frameRuns(memory, { ...layout, runBase: layout.ramBase + 0x300000 }).home, 2);
});

test('a place moved under the translated code is another layout, whose code is another key', ()=>{
    const layout = /** @type {any} */ (ownLayout({ ramSize: 1 << 20 }));
    const { id, ...fields } = layout;
    assert.equal(layoutId(fields), id);
    /** @param {string} of */
    const keyOf = of=>cacheKeys({ version: 1, features: { tailCalls: true },
        layoutId: of, bundleId: 'b' })(0x401000, 'r');
    let moved = 0;
    /** Every number of the places, moved alone. @param {any} of @param {string[]} path */
    const walk = (of, path)=>{
        for (const [name, value] of Object.entries(of))
        {
            if (typeof value === 'object')
            {
                walk(value, [...path, name]);
                continue;
            }
            const places = structuredClone(PLACES);
            [...path].reduce((at, step)=>/** @type {any} */ (at)[step], /** @type {any} */ (places))[
                name] = value + 4;
            assert.notEqual(keyOf(layoutId(fields, placesHash(places))), keyOf(id),
                [...path, name].join('.'));
            moved++;
        }
    };
    walk(PLACES, []);
    assert.ok(moved > 40, `${moved} places`);
});

test('every constant the emitter takes from the layout is one of its places', ()=>{
    const emit = new URL('../emit/', import.meta.url);
    const files = readdirSync(emit).filter(name=>/\.js$/.test(name)
        && !/test\.js$/.test(name)).map(name=>new URL(name, emit));
    files.push(...['emit-rust-former.js', 'emit-rust-module.js', 'emit-rust-regions.js']
        .map(name=>new URL(`../${name}`, import.meta.url)));
    const taken = new Set();
    for (const file of files)
    {
        for (const [, names, from] of readFileSync(file, 'utf8')
            .matchAll(/import \{([^}]*)\}\s*from '([^']*)'/g))
        {
            if (from.endsWith('/layout.js'))
            {
                names.split(',').map(name=>name.trim().split(' ')[0])
                    .filter(name=>/^[A-Z]/.test(name)).forEach(name=>taken.add(name));
            }
        }
    }
    assert.ok(taken.has('Tables') && taken.size > 8, 'the imports were read');
    assert.deepEqual([...taken].filter(name=>!(name in PLACES)), []);
});
