/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { declareGuestCode, guestFunctionOf, loadGuestCode } from './guest-code.js';

const answers = Object.freeze({ convention: /** @type {const} */ ('cdecl'), params: [],
    returns: /** @type {const} */ ('i32'), uses: [] });
/** @param {number} byte */
const compiled = byte=>({ ...answers, params: [], uses: [], code: Uint8Array.of(byte) });

test('a declared function answers for the width loaded, and names the one that is not',
    async()=>{
        const COMPILED = declareGuestCode('shapes.js', {
            area: { ...answers, wide: true }, side: { ...answers, wide: false },
        }, {
            32: async()=>({ COMPILED: { area: compiled(1), side: compiled(2) } }),
            64: async()=>({ COMPILED: { area: compiled(3) } }),
        });
        assert.throws(()=>COMPILED.area.at(64), /guest code of shapes\.js: 64 is not loaded/);
        await loadGuestCode(64);
        assert.deepEqual([...COMPILED.area.at(64)?.code ?? []], [3]);
        assert.throws(()=>COMPILED.area.at(32), /guest code of shapes\.js: 32 is not loaded/);
        await loadGuestCode(32);
        assert.deepEqual([...COMPILED.area.at(32)?.code ?? []], [1]);
        assert.equal(COMPILED.side.at(64), undefined, 'refused at 64 bits: its handler\'s trap');
        assert.deepEqual([...COMPILED.side.at(32)?.code ?? []], [2]);
    });

test('a function its table lacks is an error naming it, not a quiet trap', async()=>{
    const COMPILED = declareGuestCode('stale.js', { area: { ...answers, wide: true } },
        { 32: async()=>({ COMPILED: {} }), 64: async()=>({ COMPILED: {} }) });
    await loadGuestCode(32);
    assert.throws(()=>COMPILED.area.at(32), /stale\.js has no area at 32 bits/);
});

test('compiled records in hand make the same function', ()=>{
    const both = guestFunctionOf(compiled(1), compiled(3));
    assert.equal(both.wide, true);
    assert.equal(both.at(32)?.code[0], 1);
    assert.equal(both.at(64)?.code[0], 3);
    assert.equal(guestFunctionOf(compiled(1)).at(64), undefined);
});
