/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { glTraffic } from './gl-traffic.fixture.js';
import { glReadsAs } from './opengl.js';

/** What the fixture's load and frames read of the program's memory, by kind. */
const TEXTURES = 4;
const FRAMES = 3;
const RGBA_LEVEL = 256 * 256 * 4;
const DXT5_LEVEL = 256 * 256;
const STILL = 1 << 20;
const DYNAMIC = 64 << 10;
const CLIENT = 3 * 8 * 1024;

test('the bytes a GL call reads of the program\'s memory are counted under what it read them for',
    async()=>{
        const traffic = await glTraffic({ textures: TEXTURES, frames: FRAMES });
        assert.deepEqual(traffic.readsBy, {
            texels: TEXTURES / 2 * (RGBA_LEVEL + DXT5_LEVEL),
            buffers: STILL + FRAMES * DYNAMIC,
            mapped: FRAMES * DYNAMIC,
            arrays: FRAMES * CLIENT,
        });
        assert.equal(traffic.shipped.reads, Object.values(traffic.readsBy)
            .reduce((sum, bytes)=>sum + bytes, 0));
    });

test('a map sends none of the store it writes into the mapping: the played map writes the same',
    async()=>{
        const traffic = await glTraffic({ textures: 0, frames: FRAMES });
        assert.equal(traffic.shipped.writes, 0);
        const map = traffic.methods.find(method=>method.name === 'glMapBufferARB');
        assert.ok(map && map.count === FRAMES, 'every frame maps');
        assert.ok(map.bytes < FRAMES * 256, `the maps' records carry no store: ${map.bytes} bytes`);
        // A frame sends what the program gave it and the calls, nothing more.
        for (const bytes of traffic.frameBytes)
        {
            assert.ok(bytes < traffic.frameDataBytes + 4096,
                `a frame of ${traffic.frameDataBytes} bytes of data sent ${bytes}`);
        }
    });

test('what a GL call reads for is named by its kind', ()=>{
    assert.equal(glReadsAs('glTexSubImage2D'), 'texels');
    assert.equal(glReadsAs('glCompressedTexImage2DARB'), 'texels');
    assert.equal(glReadsAs('glTextureSubImage3D'), 'texels');
    assert.equal(glReadsAs('glDrawPixels'), 'texels');
    assert.equal(glReadsAs('glBufferSubDataARB'), 'buffers');
    assert.equal(glReadsAs('glNamedBufferData'), 'buffers');
    assert.equal(glReadsAs('glUnmapBufferARB'), 'mapped');
    assert.equal(glReadsAs('glFlushMappedBufferRange'), 'mapped');
    assert.equal(glReadsAs('glDrawElements'), 'arrays');
    assert.equal(glReadsAs('glMultiDrawArrays'), 'arrays');
    assert.equal(glReadsAs('glCallLists'), 'arrays');
    assert.equal(glReadsAs('glShaderSourceARB'), 'programs');
    assert.equal(glReadsAs('glLightfv'), 'other');
});
