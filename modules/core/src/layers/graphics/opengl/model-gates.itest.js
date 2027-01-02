/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gates of what the engine's side of OpenGL answers, with the core in Rust there
 * (roadmap/opengl-one-core.md): a buffer's bytes kept by the side that draws alone, a thread that
 * ends with its context, what a program leaves behind, and a program's memory past 4 GiB.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.BOTTLIFY_GL_MODELS = 'engine';
await import('./stores-away.itest.js');
await import('./left-behind.itest.js');
await import('./thread-ended.itest.js');
await import('./far-memory.itest.js');
await import('./multi-draw.itest.js');

const { begin, side, VERTICES } = await import('./two-sides.fixture.js');
const { GL } = await import('./constants.js');

test('a draw from a mapped buffer, or an image, is an error and a loss said', async t=>{
    const on = await side(true);
    t.after(on.end);
    await begin(on);
    const names = 0x3000;
    /** @param {number} target @param {number} bytes */
    const mapped = async(target, bytes)=>{
        await on.gl('glGenBuffersARB', 1, names);
        await on.gl('glBindBufferARB', target, new DataView(new Uint8Array(on.read(names, 4))
            .buffer).getUint32(0, true));
        await on.gl('glBufferDataARB', target, bytes, VERTICES, GL.STATIC_DRAW);
        assert.notEqual(await on.gl('glMapBufferARB', target, GL.WRITE_ONLY), 0);
    };
    const draw = ()=>on.gl('glDrawArrays', GL.TRIANGLES, 0, 3);
    await mapped(GL.ARRAY_BUFFER, 36);
    await on.gl('glVertexPointer', 3, GL.FLOAT, 0, 0);
    await on.gl('glEnableClientState', GL.VERTEX_ARRAY);
    const before = on.said.length;
    await draw();
    await draw();
    assert.equal(await on.gl('glGetError'), GL.INVALID_OPERATION);
    const lost = ()=>on.said.slice(before).map(String).filter(one=>/mapped \(glMapBuffer\)/.test(one));
    assert.equal(lost().length, 2, 'each is counted');
    await on.gl('glUnmapBufferARB', GL.ARRAY_BUFFER);
    await draw();
    assert.equal(await on.gl('glGetError'), GL.NO_ERROR);
    await mapped(GL.PIXEL_UNPACK_BUFFER, 64);
    await on.gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0);
    assert.equal(await on.gl('glGetError'), GL.INVALID_OPERATION);
    assert.match(lost()[2], /^.*pixels from or to/);
    assert.equal(lost().length, 3);
});
