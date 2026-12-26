/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An object of one the program deleted is as one just made: whatever the first was left as, in
 * any field it has, none of it is in the next. Its versions alone go on rising.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';
import { Level, createShareGroup, createTextureObject, levelOf } from './objects.js';

/** What stays from one to the next on purpose. */
const RISING = new Set(['version', 'parametersVersion']);

/** Every field of `object` but `kept` left as nothing leaves them. @param {any} object
 * @param {string[]} kept */
const spoil = (object, kept)=>{
    for (const key of Object.keys(object))
    {
        if (!kept.includes(key) && !RISING.has(key))
        {
            object[key] = 'of the first';
        }
    }
};
/** Its fields, the rising ones apart. @param {any} object */
const fieldsOf = object=>Object.fromEntries(Object.entries(object)
    .filter(([key])=>!RISING.has(key)));

test('a buffer object filled again is a new one, its version higher', ()=>{
    const { buffers } = createShareGroup();
    const first = buffers.make(1);
    first.flushed.push({ start: 0, end: 4 });
    first.version = 7;
    // The record `written` is filled out of, of nothing while that is null.
    spoil(first, ['flushed', 'writtenRange']);
    buffers.remove(1);
    buffers.letGo(first);
    const next = buffers.make(2);
    assert.equal(next, first);
    assert.deepEqual(fieldsOf(next), fieldsOf(createShareGroup().buffers.make(2)));
    assert.ok(next.version > 7);
});

test('a texture filled again is a new one, its version higher and its lists empty', ()=>{
    const { textures } = createShareGroup();
    const first = textures.make(1, GL.TEXTURE_CUBE_MAP);
    first.parameters.set(GL.TEXTURE_MIN_FILTER, GL.LINEAR);
    first.levels.set(3, new Level({ width: 4, height: 4, internalFormat: GL.RGBA8,
        baseFormat: GL.RGBA }));
    first.levels.viewed = true;
    first.dirty.set(3, null);
    first.borderColour = new Float64Array(4).fill(1);
    first.images[0] = { texture: first, face: 0, cube: true };
    first.parametersVersion = 7;
    // One a view is over, and a view, are let go of to nobody.
    spoil(first, ['parameters', 'levels', 'dirty', 'images', 'view',
        'awake', 'listed']);
    textures.remove(1);
    textures.letGo(first);
    const next = textures.make(2, GL.TEXTURE_RECTANGLE);
    assert.equal(next, first);
    assert.deepEqual(next.images, [{ texture: next, face: 0, cube: false }]);
    const { parameters, levels, dirty } = next;
    const fresh = createTextureObject(2, GL.TEXTURE_RECTANGLE);
    for (const of of [next, fresh])
    {
        // Its lists are looked at below, and the five after them found again before they are
        // read (`knownOf`).
        for (const key of ['parameters', 'levels', 'dirty', 'images', 'awake', 'complete',
            'baseSized', 'baseLevel', 'swizzle', 'compares'])
        {
            /** @type {any} */ (of)[key] = null;
        }
    }
    assert.deepEqual(fieldsOf(next), fieldsOf(fresh));
    assert.equal(next.knownAt, -1);
    assert.ok(next.parametersVersion > 7);
    assert.deepEqual([...parameters], []);
    assert.equal(parameters.get(GL.TEXTURE_MIN_FILTER), GL.LINEAR, 'a rectangle\'s own');
    assert.equal(parameters.get(GL.TEXTURE_WRAP_S), GL.CLAMP_TO_EDGE);
    assert.deepEqual([levels.size, levels.viewed, dirty.size], [0, false, 0]);
});

test('a level filled again is a new one, and one a view reads is never another', ()=>{
    const shape = { width: 8, height: 2, internalFormat: GL.RGBA8, baseFormat: GL.RGBA };
    const levels = /** @type {any} */ (createTextureObject(1, GL.TEXTURE_2D)).levels;
    const first = levelOf(shape);
    levels.set(0, first);
    // Freed of what it holds as it leaves; the rest may be anything.
    for (const key of ['fourthColour', 'asked', 'border', 'compressedFormat', 'compressedBytes',
        'source', 'sized', 'depth'])
    {
        /** @type {any} */ (first)[key] = 'of the first';
    }
    levels.delete(0);
    const next = levelOf(shape);
    assert.equal(next, first);
    assert.deepEqual(next, new Level(shape));
    levels.viewed = true;
    levels.set(0, next);
    levels.delete(0);
    assert.notEqual(levelOf(shape), next);
});
