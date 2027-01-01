/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { GL } from './constants.js';
import { GL_PLACES, floatBits, runOn } from '../gpu-programs.fixture.js';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc');
const HDC = 0x900d;

/**
 * A program draws for a while, and ends. What Chrome's compiled code holds is not seen here, as
 * node's lets go of it: `tools/checks/check-wasm-callers.mjs` is for that.
 *
 * @param {typeof GL_PLACES[number]} where
 * @returns {Promise<WeakRef<WebAssembly.Memory>>} its run's memory
 */
async function played(where){
    const { guest, process, end } = await runOn(/** @type {any} */ ({ after: ()=>{} }), where,
        { quiet: true });
    const memory = new WeakRef(guest.lent.run.memory);
    const { api } = await process();
    const table = api.create('opengl', { present: ()=>{} }).table;
    /** @param {string} name @param {number[]} args */
    const gl = (name, ...args)=>table[name].handler(args);
    const at = guest.allocate(0x1000);
    const data = guest.allocate(0x10000);
    gl('wglSetPixelFormat', HDC, 1, 0);
    assert.equal(gl('wglMakeCurrent', HDC, gl('wglCreateContext', HDC)), 1);
    gl('glGenTextures', 1, at);
    const name = new DataView(guest.whole.buffer).getUint32(at, true);
    gl('glEnable', GL.TEXTURE_2D);
    gl('glBindTexture', GL.TEXTURE_2D, name);
    gl('glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
    gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, 16, 16, 0, GL.RGBA, GL.UNSIGNED_BYTE, data);
    gl('glEnableClientState', GL.VERTEX_ARRAY);
    for (let frame = 0; frame < 60; frame++)
    {
        for (let draw = 0; draw < 100; draw++)
        {
            gl('glBindBufferARB', GL.ARRAY_BUFFER, 1);
            gl('glBufferDataARB', GL.ARRAY_BUFFER, 64, data, GL.STREAM_DRAW);
            gl('glVertexPointer', 2, GL.FLOAT, 0, 0);
            gl('glDrawArrays', GL.TRIANGLES, 0, 3);
            gl('glBindBufferARB', GL.ARRAY_BUFFER, 0);
            gl('glVertexPointer', 2, GL.FLOAT, 0, data);
            gl('glDrawElements', GL.TRIANGLES, 3, GL.UNSIGNED_INT, data + 0x100);
            gl('glBegin', GL.TRIANGLES);
            [0, 1, 2].forEach(k=>gl('glVertex2f', floatBits(k), floatBits(k & 1)));
            gl('glEnd');
        }
        gl('glTexSubImage2D', GL.TEXTURE_2D, 0, 0, 0, 16, 16, GL.RGBA, GL.UNSIGNED_BYTE, data);
        assert.equal(await gl('wglSwapBuffers', HDC), 1);
        await gl('glReadPixels', 0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, at + 0x100);
    }
    await end();
    return memory;
}

for (const where of GL_PLACES)
{
    test(`drawn on the ${where}: a run that ended leaves nothing that holds its memory`,
        { timeout: 120_000 }, async()=>{
            const memory = await played(where);
            for (let turn = 0; turn < 5; turn++)
            {
                await new Promise(done=>{
                    setTimeout(done, 20);
                });
                gc();
            }
            assert.equal(memory.deref() === undefined, true, 'the memory is held');
        });
}
