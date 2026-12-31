/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KINDS, buildCase, differences } from './d3dx-copy-gate.mjs';

test('the programs make every kind of load, each between ends it is of', ()=>{
    const met = new Set();
    for (let seed = 0; seed < 60; seed++)
    {
        const { plan, kinds } = buildCase(seed);
        plan.copies.forEach(({ from, to }, k)=>{
            met.add(kinds[k]);
            const [one, other] = [from, to].map(({ shape, level, face })=>
                `${shape} ${level} ${face}`);
            assert.equal(one === other, ['onto itself', 'over its own source'].includes(kinds[k]));
            for (const { rect, shape, level } of [from, to])
            {
                const side = plan.shapes[shape].width >> level;
                assert.ok(!rect || (rect.left >= 0 && rect.top >= 0 && rect.right > rect.left
                    && rect.bottom > rect.top && rect.right <= side && rect.bottom <= side));
            }
        });
    }
    assert.deepEqual([...met].sort(), Object.keys(KINDS).sort());
});

test('a texel that differs, a load refused and one made the wrong way are each told', ()=>{
    const played = (/** @type {number[]} */ bytes, /** @type {string[]} */ calls, answer = 0)=>
        ({ loads: [{ bytes, calls, answer }] });
    const through = played([1, 2, 3, 4], ['GetRenderTargetData']);
    /** @param {any} straight @param {string} [format] */
    const told = (straight, format = 'A8R8G8B8')=>differences(['one format'], [format], straight,
        through);
    assert.deepEqual(told(played([1, 2, 3, 4], ['StretchRect'])), []);
    assert.match(told(played([1, 2, 3, 5], ['StretchRect'])).join(), /byte 3 is 5/);
    assert.deepEqual(told(played([1, 2, 3, 5], ['StretchRect']), 'X8R8G8B8'), []);
    assert.match(told(played([1, 9, 3, 4], ['StretchRect']), 'X8R8G8B8').join(), /byte 1 is 9/);
    assert.match(told(played([1, 2, 3, 4], ['GetRenderTargetData'])).join(), /program's memory/);
    assert.match(told(played([1, 2, 3, 4], ['StretchRect'], 5)).join(), /answered 0x5/);
});
