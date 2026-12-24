/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHeldByHolder, heldKind } from './held-bytes.js';
import { D3D10_CPU_ACCESS, D3D10_RESOURCE_DIMENSION } from './constants.js';

test('a resource\'s bytes are counted under what holds them', ()=>{
    const { BUFFER, TEXTURE2D } = D3D10_RESOURCE_DIMENSION;
    /** @param {number} dimension @param {any} layout @param {boolean} given @param {number} access */
    const kind = (dimension, layout, given = false, access = 0)=>
        heldKind({ dimension, desc: { CPUAccessFlags: access } }, layout, given);
    const none = { format: null, storage: null };
    const plain = { format: 'rgba8unorm', storage: { depth: false, conversion: null } };
    assert.equal(kind(BUFFER, none, true), 'buffer-given');
    assert.equal(kind(BUFFER, none), 'buffer-later');
    assert.equal(kind(BUFFER, none, true, D3D10_CPU_ACCESS.WRITE), 'mapped-buffer');
    assert.equal(kind(TEXTURE2D, plain, true, D3D10_CPU_ACCESS.READ), 'mapped-texture');
    assert.equal(kind(TEXTURE2D, plain, true), 'texture-given');
    assert.equal(kind(TEXTURE2D, plain), 'texture-later');
    assert.equal(kind(TEXTURE2D, none, true), 'texture-undrawn');
    assert.equal(kind(TEXTURE2D, { format: 'depth24plus', storage: { depth: true } }, true),
        'texture-depth');
    assert.equal(kind(TEXTURE2D, { format: 'rgba8unorm',
        storage: { conversion: 'b5g6r5' } }, true), 'texture-converted');
});

test('the line says what is held now, how many, and the most it came to', ()=>{
    const by = createHeldByHolder();
    assert.equal(by.line(), 'nothing');
    const [one, two, three] = [{}, {}, {}];
    by.held(one, 'texture-given', 2 << 20);
    by.held(two, 'texture-given', 1 << 20);
    by.held(three, 'buffer-later', 1 << 19);
    by.letGo(one);
    by.letGo(one);
    assert.equal(by.line(), 'texture-given 1: 1.00 MiB (most 3.00); buffer-later 1: 0.50 MiB'
        + ' (most 0.50)');
});
