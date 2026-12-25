/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { packSeed } from '../../modules/core/src/layers/cpu/internal/translation-store.js';
import { frame } from '../../modules/cork/src/runtime/record-frame.js';
import { packRegion } from '../../modules/cork/src/runtime/cache.js';
import { modulesOf } from './module-owners.mjs';

test('a seed\'s modules are each taken once, a region that names another\'s module none', async()=>{
    const region = { labels: [0x1000, 0], cut: [], entryTop: 6, instructions: 42 };
    const wasm = (/** @type {number} */ last)=>new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
        last]);
    /** @type {[string, Uint8Array][]} */
    const records = [];
    for (const [k, module] of [wasm(1), wasm(2), wasm(1), new Uint8Array(0)].entries())
    {
        records.push([`${String(k).padStart(16, '0')}.cork`,
            await frame(packRegion(/** @type {any} */ ({ ...region, module })))]);
    }
    assert.deepEqual(modulesOf(packSeed(records))?.map(one=>one.at(-1)), [1, 2]);
    assert.equal(modulesOf(new Uint8Array(64)), null, 'no seed is no empty one');
});
