/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createShareGroup, createTextureObject, markDirty, unionRect } from './objects.js';
import { GL } from './constants.js';

test('unionRect covers both rectangles exactly', ()=>{
    assert.deepEqual(
        unionRect({ x: 1, y: 1, width: 3, height: 3 }, { x: 2, y: 2, width: 3, height: 3 }),
        { x: 1, y: 1, width: 4, height: 4 });
    assert.deepEqual(
        unionRect({ x: 5, y: 5, width: 1, height: 1 }, { x: 0, y: 0, width: 1, height: 1 }),
        { x: 0, y: 0, width: 6, height: 6 });
});

test('markDirty records a first rectangle as it is', ()=>{
    const texture = createTextureObject(1, GL.TEXTURE_2D);
    markDirty(texture, 0, { x: 2, y: 3, width: 4, height: 5 });
    assert.deepEqual(texture.dirty.get(0), [{ x: 2, y: 3, width: 4, height: 5 }]);
});

test('markDirty keeps a second rectangle apart from the first, one inside another dropped', ()=>{
    const texture = createTextureObject(1, GL.TEXTURE_2D);
    markDirty(texture, 0, { x: 0, y: 0, width: 2, height: 2 });
    markDirty(texture, 0, { x: 1, y: 1, width: 2, height: 2 });
    assert.deepEqual(texture.dirty.get(0), [{ x: 0, y: 0, width: 2, height: 2 },
        { x: 1, y: 1, width: 2, height: 2 }]);
    markDirty(texture, 0, { x: 1, y: 1, width: 1, height: 1 });
    assert.equal(texture.dirty.get(0)?.length, 2, 'inside one held');
    markDirty(texture, 0, { x: 0, y: 0, width: 4, height: 4 });
    assert.deepEqual(texture.dirty.get(0), [{ x: 0, y: 0, width: 4, height: 4 }],
        'around both');
});

test('markDirty with null always wins: the whole level, however small a rect follows', ()=>{
    const texture = createTextureObject(1, GL.TEXTURE_2D);
    markDirty(texture, 0, null);
    markDirty(texture, 0, { x: 0, y: 0, width: 1, height: 1 });
    assert.equal(texture.dirty.get(0), null,
        'a rect written after a full upload does not shrink it');
});

test('markDirty with null overrides any rect already recorded', ()=>{
    const texture = createTextureObject(1, GL.TEXTURE_2D);
    markDirty(texture, 0, { x: 0, y: 0, width: 1, height: 1 });
    markDirty(texture, 0, null);
    assert.equal(texture.dirty.get(0), null);
});

test('markDirty keeps each level key separate', ()=>{
    const texture = createTextureObject(1, GL.TEXTURE_2D);
    markDirty(texture, 0, { x: 0, y: 0, width: 1, height: 1 });
    markDirty(texture, 1, null);
    assert.deepEqual(texture.dirty.get(0), [{ x: 0, y: 0, width: 1, height: 1 }]);
    assert.equal(texture.dirty.get(1), null);
});

test('a namespace hands out the lowest unused names, whatever was given, named and freed', ()=>{
    // Against the rule as it reads: from 1 up, the first name neither reserved nor an object's.
    const { textures } = createShareGroup();
    /** @type {Set<number>} */
    const used = new Set();
    /** @param {number} count  the lowest name so many in a row are unused from */
    const lowest = count=>{
        for (let first = 1; ; first++)
        {
            if (Array.from({ length: count }, (_, i)=>first + i).every(name=>!used.has(name)))
            {
                return first;
            }
        }
    };
    let state = 7;
    const next = (/** @type {number} */ below)=>(state = Math.imul(state, 1103515245) + 12345
        >>> 0) % below;
    for (let step = 0; step < 3000; step++)
    {
        const kind = next(5);
        if (kind === 0)
        {
            const names = textures.reserve(1 + next(6));
            for (const name of names)
            {
                assert.equal(name, lowest(1));
                used.add(name);
            }
        }
        else if (kind === 1)
        {
            const count = 1 + next(9);
            assert.equal(textures.reserveRange(count), lowest(count));
        }
        else if (kind === 2)
        {
            // A program may name an object it never asked a name for.
            const name = 1 + next(60);
            textures.define(name, {});
            used.add(name);
        }
        else
        {
            const name = next(60);
            textures.remove(name);
            used.delete(name);
        }
    }
});

test('names given by the thousand are found without a walk over those in use', ()=>{
    const { textures } = createShareGroup();
    textures.reserve(4000);
    let looks = 0;
    const has = textures.reserved.has.bind(textures.reserved);
    textures.reserved.has = name=>{
        looks++;
        return has(name);
    };
    textures.reserve(100);
    assert.ok(looks <= 300, `${looks} looks for 100 names`);
});
