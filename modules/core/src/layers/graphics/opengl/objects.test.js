/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    DirtyLevels, Level, createProgramObject, createShareGroup, createTextureObject, knownOf,
    levelKey, localsOf, markDirty, replaceBytes,
    textureEdits, unionRect,
} from './objects.js';
import { GL } from './constants.js';
import { TEX, sizedFormatOf } from './formats.js';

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

test('what is known of a texture follows every way its levels and parameters change', ()=>{
    const texture = createTextureObject(1, GL.TEXTURE_2D);
    const known = ()=>{
        const { complete, baseLevel, baseSized, swizzle, compares } = knownOf(texture);
        return [complete, baseLevel, baseSized?.name, swizzle, compares];
    };
    const level = (/** @type {number} */ side)=>new Level({ width: side, height: side,
        internalFormat: TEX.RGBA8UI, baseFormat: GL.RGBA, sized: sizedFormatOf(TEX.RGBA8UI) });
    assert.deepEqual(known(), [false, 0, undefined, '', false]);
    texture.parameters.set(GL.TEXTURE_MIN_FILTER, GL.NEAREST);
    texture.levels.set(levelKey(0), level(4));
    assert.deepEqual(known(), [true, 0, 'RGBA8UI', '', false]);
    texture.parameters.set(GL.TEXTURE_BASE_LEVEL, 1);
    assert.deepEqual(known(), [false, 1, undefined, '', false]);
    texture.levels.set(levelKey(1), level(2));
    assert.deepEqual(known(), [true, 1, 'RGBA8UI', '', false]);
    texture.levels.delete(levelKey(1));
    assert.deepEqual(known(), [false, 1, undefined, '', false]);
    texture.parameters.set(GL.TEXTURE_BASE_LEVEL, 0);
    texture.parameters.set(GL.TEXTURE_SWIZZLE_R, GL.BLUE);
    texture.parameters.set(TEX.TEXTURE_COMPARE_MODE, TEX.COMPARE_REF_TO_TEXTURE);
    assert.deepEqual(known(), [true, 0, 'RGBA8UI', 'bgba', true]);
    texture.parameters.set(GL.TEXTURE_SWIZZLE_R, GL.RED);
    assert.deepEqual(known(), [true, 0, 'RGBA8UI', '', true]);
    texture.levels.clear();
    assert.deepEqual(known(), [false, 0, undefined, '', true]);
});

test('a level given blocks or rid of them is an edit, its texels are not', ()=>{
    const level = new Level({ width: 4, height: 4,
        internalFormat: GL.COMPRESSED_RGB_S3TC_DXT1_EXT, baseFormat: GL.RGB });
    let edits = textureEdits;
    level.compressed = { format: level.internalFormat, bytes: new Uint8Array(8) };
    assert.ok(textureEdits > edits, 'given');
    edits = textureEdits;
    replaceBytes(level, 'compressed', null);
    assert.ok(textureEdits > edits, 'rid of');
    edits = textureEdits;
    level.texels = new Uint8Array(64);
    assert.equal(textureEdits, edits);
});

test('the levels written are a map over lists that keep their room: every call answers as a Map'
    + ' of the same calls', ()=>{
    const own = new DirtyLevels();
    /** @type {Map<number, any>} */
    const model = new Map();
    let state = 7;
    const below = (/** @type {number} */ n)=>(state = Math.imul(state, 1103515245) + 12345
        & 0x7fffffff) % n;
    for (let step = 0; step < 5000; step++)
    {
        const key = below(7) * 32 + below(3);
        const what = below(10);
        if (what < 5)
        {
            const rects = below(3) ? [{ x: step, y: 0, width: 1, height: 1 }] : null;
            own.set(key, rects);
            model.set(key, rects);
        }
        else if (what < 8)
        {
            assert.equal(own.delete(key), model.delete(key));
        }
        else if (what === 8 && below(20) === 0)
        {
            own.clear();
            model.clear();
        }
        else
        {
            /** @type {[number, any][]} */
            const told = [];
            /** @type {[number, any][]} */
            const expected = [];
            const each = (/** @type {typeof own | typeof model} */ of, /** @type {any[]} */ into)=>
                of.forEach((/** @type {any} */ rects, /** @type {number} */ at)=>{
                    into.push([at, rects]);
                    at % 3 === 1 && of.delete(at);
                });
            each(own, told);
            each(model, expected);
            assert.deepEqual(told, expected);
        }
        assert.deepEqual([own.size, own.has(key), own.get(key), own.keys()],
            [model.size, model.has(key), model.get(key), [...model.keys()]]);
    }
});

test('programs of no local parameter set read one list of zeros, and one set has its own', ()=>{
    const [one, other] = [1, 2].map(name=>createProgramObject(name, 0, 96));
    assert.equal(one.local, other.local);
    localsOf(one)[4] = 0.5;
    assert.equal(localsOf(one), one.local);
    assert.equal(one.local[4], 0.5);
    assert.ok(other.local.every(value=>value === 0));
});
