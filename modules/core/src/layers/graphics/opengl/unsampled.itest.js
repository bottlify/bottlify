/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** A texture a draw without a shader has and Rust does not sample is a loss said, once, and only
 * where no other target of the unit goes before it. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';

process.env.BOTTLIFY_GL_MODELS = 'both';
const { HDC, VERTICES, begin, side } = await import('./two-sides.fixture.js');
const TEXELS = 0xc000;
const GIVEN = [0, GL.RGBA, GL.UNSIGNED_BYTE, TEXELS];

/** @type {[string, number, string, number[]][]} */
const TARGETS = [['a volume', 0x806f, 'glTexImage3D', [2, 2, 2]],
    ['a rectangle', 0x84f5, 'glTexImage2D', [2, 2]],
    ['a texture of one dimension', GL.TEXTURE_1D, 'glTexImage1D', [2]]];

for (const [name, target, image, sizes] of TARGETS)
{
    test(`${name} enabled without a shader is said`, async t=>{
        const on = await side(true);
        t.after(()=>on.end());
        const { gl } = on;
        await begin(on);
        await gl('glVertexPointer', 3, GL.FLOAT, 0, VERTICES);
        await gl('glEnableClientState', GL.VERTEX_ARRAY);
        const draw = async()=>{
            await gl('glDrawArrays', GL.TRIANGLES, 0, 3);
            await gl('wglSwapBuffers', HDC);
            await on.settled();
        };
        const given = async(/** @type {number} */ at, /** @type {string} */ call,
            /** @type {number[]} */ size)=>
        {
            await gl('glTexParameteri', at, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
            await gl(call, at, 0, GL.RGBA, ...size, ...GIVEN);
        };
        await gl('glBindTexture', target, 1);
        await gl('glEnable', target);
        await draw();
        assert.deepEqual(on.said, [], 'none is complete');
        await given(target, image, sizes);
        await gl('glDisable', target);
        await draw();
        assert.deepEqual(on.said, [], 'none is enabled');
        await gl('glEnable', target);
        if (target === GL.TEXTURE_1D)
        {
            await gl('glEnable', GL.TEXTURE_2D);
            await draw();
            assert.deepEqual(on.said, [], 'two dimensions go before one');
            await gl('glDisable', GL.TEXTURE_2D);
        }
        await draw();
        await draw();
        assert.equal(on.said.length, 1, on.said.join());
        assert.match(on.said[0], /without a shader is not sampled/);
    });
}
