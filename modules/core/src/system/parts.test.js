/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createParts } from './parts.js';

test('a part is asked for by name before it is loaded: an error naming it', ()=>{
    const parts = createParts('shapes', { square: async()=>4 });
    assert.throws(()=>parts.get('square'), /shapes: square is not loaded/);
});

test('a loaded part answers at once, brought once however many ask', async()=>{
    let brought = 0;
    const parts = createParts('shapes', { square: async()=>{
        brought++;
        return 4;
    } });
    await Promise.all([parts.load('square'), parts.load('square')]);
    await parts.load('square');
    assert.equal(parts.get('square'), 4);
    assert.equal(brought, 1);
});

test('a name no part has is refused, loading and asking', async()=>{
    const parts = createParts('shapes', { square: async()=>4 });
    await assert.rejects(async()=>parts.load(/** @type {any} */ ('circle')),
        /shapes: there is no circle/);
    assert.throws(()=>parts.get(/** @type {any} */ ('circle')), /shapes: circle is not loaded/);
});

test('a part that failed to come is told, and brought again when next asked for', async()=>{
    let tries = 0;
    const parts = createParts('shapes', { square: async()=>{
        if (tries++ === 0)
        {
            throw new Error('offline');
        }
        return 4;
    } });
    await assert.rejects(async()=>parts.load('square'), /offline/);
    assert.throws(()=>parts.get('square'), /not loaded/);
    await parts.load('square');
    assert.equal(parts.get('square'), 4);
});
