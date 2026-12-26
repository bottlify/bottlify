/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A level that holds nothing here rests as a number (`TextureLevels`): woken it is what it was,
 * field for field, and looked at it wakes nobody. What a program sees of it is
 * `texture-answers.itest.js`'s to say.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';
import { TEX, sizedFormatOf } from './formats.js';
import { BytesElsewhere } from '../internal/spill.js';
import { FACE_STRIDE, Level, blocksOnDevice, createShareGroup, isTextureComplete, levelKey,
    levelOf } from './objects.js';

const PLAIN = { width: 8, height: 4, internalFormat: GL.RGBA8, baseFormat: GL.RGBA };
const DXT5 = GL.COMPRESSED_RGBA_S3TC_DXT5_EXT;
const MADE = Object.assign(new BytesElsewhere(), { shared: true });

/** A copy on the device as `gpu.js` keeps it, that gives a level its home. */
const copyOf = ()=>({
    standalone: false,
    /** @param {any} level @param {number} at @param {number} face */
    home(level, at, face){
        level.home = { copy: this, level: at, face };
        level.releaseHome = ()=>{};
    },
});
/** A texture of a group with nothing in it. @param {number} [target] */
const made = (target = GL.TEXTURE_2D)=>{
    const group = createShareGroup();
    const texture = group.textures.make(1, target);
    texture.copy = copyOf();
    return { group, texture };
};
/** Whether the level at `key` is at rest. @param {any} texture @param {number} key */
const resting = (texture, key)=>typeof texture.levels.near[key] === 'number';
/** A level's fields but the home kept to be filled again. @param {any} level */
const fieldsOf = ({ spareHome, ...fields })=>{
    void spareHome;
    return fields;
};

test('a level put to rest and got again is as it was, of each kind that rests', ()=>{
    const kinds = [PLAIN, { ...PLAIN, depth: 1 }, { ...PLAIN, depth: 6 }, { ...PLAIN, border: 1 },
        { ...PLAIN, asked: true, compressedFormat: DXT5, compressedBytes: 32 },
        { ...PLAIN, internalFormat: DXT5, compressedFormat: DXT5, compressedBytes: 32,
            texels: MADE, compressed: blocksOnDevice(DXT5) },
        { ...PLAIN, internalFormat: TEX.RGBA16F, sized: sizedFormatOf(TEX.RGBA16F), texels: MADE }];
    for (const homed of [false, true])
    {
        for (const fourth of [false, true])
        {
            const { group, texture } = made(GL.TEXTURE_CUBE_MAP);
            const before = kinds.map((fields, face)=>{
                const level = levelOf(fields);
                level.fourthColour = fourth;
                homed && texture.copy.home(level, 2, face);
                texture.levels.set(levelKey(2, face), level);
                return fieldsOf({ ...level });
            });
            group.rest();
            before.forEach((fields, face)=>{
                const key = levelKey(2, face);
                assert.ok(resting(texture, key), `kind ${face} rests`);
                assert.equal(texture.levels.shapeOf(key)?.width, 8);
                assert.equal(texture.levels.anyFourthColour(), fourth);
                assert.ok(resting(texture, key), 'looked at, not woken');
                const level = texture.levels.get(key);
                assert.ok(level instanceof Level);
                const now = fieldsOf(level);
                homed && (now.releaseHome = fields.releaseHome);
                assert.deepEqual(now, fields, `kind ${face}`);
                assert.equal(texture.levels.get(key), level, 'the level from now on');
            });
        }
    }
});

test('a level with bytes, writes to send, a home elsewhere or a view over it does not rest', ()=>{
    const { group, texture } = made();
    const { levels } = texture;
    /** @type {((level: any) => void)[]} */
    const holds = [level=>{ level.heldTexels = new Uint8Array(4); },
        level=>{ level.heldTexels = new BytesElsewhere(); },
        level=>{ level.heldData = new Uint8Array(4); },
        level=>{ level.heldCompressed = { format: DXT5, bytes: new Uint8Array(16) }; },
        level=>{ level.blockWrites = []; },
        level=>copyOf().home(level, 0, 0),
        level=>texture.copy.home(level, 1, 0)];
    for (const hold of holds)
    {
        const level = levelOf(PLAIN);
        hold(level);
        levels.set(0, level);
        group.rest();
        assert.equal(levels.get(0), level, hold.toString());
    }
    levels.set(0, levelOf(PLAIN));
    levels.viewed = true;
    group.rest();
    assert.ok(!resting(texture, 0));
});

test('a texture asked whether it is complete wakes none of its levels, and one replaced, deleted'
    + ' or its texture\'s last goes as any', ()=>{
    const { group, texture } = made();
    for (let at = 0; at < 4; at++)
    {
        texture.levels.set(at, levelOf({ ...PLAIN, width: 8 >> at, height: Math.max(1, 4 >> at) }));
    }
    group.rest();
    assert.equal(isTextureComplete(texture), true);
    assert.deepEqual([0, 1, 2, 3].map(key=>resting(texture, key)), [true, true, true, true]);
    assert.equal(texture.levels.size, 4);
    assert.ok(texture.levels.has(3) && !texture.levels.has(FACE_STRIDE));
    texture.levels.set(3, levelOf(PLAIN));
    texture.levels.delete(2);
    assert.deepEqual([...texture.levels.keys()], [0, 1, 3]);
    group.textures.remove(1);
    const { levels } = texture;
    levels.clear();
    group.textures.letGo(texture);
    assert.equal(levels.size, 0);
    group.rest();
});
