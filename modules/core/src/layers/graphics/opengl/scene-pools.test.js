/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The values a draw's scene hands out again (`recent` in `context-scene.js`): a shadow's
 * two-sided stencil taking turns among a dozen states, front and back, is found in the
 * pool, not made at every draw. Twelve states are 24 faces, past the 8 the pool held.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';
import { createGlContext } from './context.js';
import { glRun } from './run.fixture.js';
import { bytesMadeIn } from './allocation-by-file.fixture.js';

const TWO_SIDE = 0x8910;

test('two-sided stencil states taking turns, front and back, make no face a draw', async()=>{
    const holds = (/** @type {string} */ name, /** @type {number} */ length)=>({
        bytes: new Uint8Array(length), release(){}, until(){} });
    const gl = /** @type {any} */ (createGlContext({ run: glRun, holds }));
    gl.attach({ width: 4, height: 4, doubleBuffered: false, depthBits: 24, stencilBits: 8 });
    gl.glEnable(GL.STENCIL_TEST);
    gl.glEnable(TWO_SIDE);
    const STATES = 12;
    /** @param {number} n */
    const draw = n=>{
        const k = n % STATES;
        gl.glActiveStencilFaceEXT(GL.BACK);
        gl.glStencilOp(GL.KEEP, k & 1 ? GL.INCR : GL.DECR, GL.KEEP);
        gl.glStencilFunc(GL.ALWAYS, k, 255);
        gl.glActiveStencilFaceEXT(GL.FRONT);
        gl.glStencilOp(GL.KEEP, k & 1 ? GL.DECR : GL.INCR, GL.KEEP);
        gl.glStencilFunc(GL.ALWAYS, k, 255);
        gl.glBegin(GL.TRIANGLES);
        gl.glVertex2f(0, 0);
        gl.glVertex2f(1, 0);
        gl.glVertex2f(0, 1);
        gl.glEnd();
    };
    const work = ()=>{
        for (let n = 0; n < 2000; n++)
        {
            draw(n);
        }
    };
    // Warm: the pool fills and the code tiers up before the count.
    for (let round = 0; round < 3; round++)
    {
        work();
    }
    const bytes = await bytesMadeIn('opengl/context-scene.js', work, { windows: 5 });
    assert.equal(gl.glGetError(), GL.NO_ERROR);
    // A face made at every draw came to 650 KB here.
    assert.ok(bytes < 8192, `${bytes} bytes the scene made for 2000 draws`);
});
