/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { heapGrownBy } from '../../system/heap-grown.fixture.js';
import { cacheSpace } from './module.js';

test('a space keeps nothing of the names it was asked, however many', ()=>{
    const NAMES = 20_000;
    const keys = Array.from({ length: NAMES }, (_, i)=>`${i}.cork`);
    let asked = 0;
    let last = '';
    // A reader that keeps none either, so what stays is the space's.
    const space = cacheSpace(/** @type {any} */ ({ look: (/** @type {string} */ name)=>{
        asked++;
        last = name;
        return null;
    } }), 'translations');
    const kept = heapGrownBy(()=>keys.forEach(key=>space.look(key))) / NAMES;
    assert.equal(asked, NAMES);
    assert.equal(last, `translations/${NAMES - 1}.cork`);
    assert.ok(kept < 8, `${kept.toFixed(1)} bytes a name`);
});
