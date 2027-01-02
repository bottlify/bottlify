/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Shaders as programs write them (`shaders-taken.fixture.js`), compiled, linked and drawn with by
 * the renderer in Rust with nothing said; and those refused, with the reason in the log. A page's
 * GPU takes the texts made of them in `gl-language-gate.mjs`. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';
import { REFUSED, TAKEN } from './shaders-taken.fixture.js';

process.env.BOTTLIFY_GL_MODELS = 'both';
// reference: the fixture holds the old renderer for other tests, and nothing here draws by it.
const { HDC, VERTICES, begin, side } = await import('./two-sides.fixture.js');

const [NAMES, LOG, TEXT] = [0x3000, 0x3010, 0x10000];
const LOG_BYTES = 300;
const PLAIN = 'void main(){ gl_Position = gl_Vertex; }';

/** @param {any} on @param {string} vertex @param {string} fragment */
async function linked(on, vertex, fragment){
    const { gl } = on;
    const program = await gl('glCreateProgram');
    let log = '';
    for (const [stage, text] of /** @type {const} */ ([[GL.VERTEX_SHADER, vertex],
        [GL.FRAGMENT_SHADER, fragment]]))
    {
        const shader = await gl('glCreateShader', stage);
        on.write(TEXT, new TextEncoder().encode(`${text}\0`));
        on.write(NAMES, new Uint8Array(Uint32Array.of(TEXT).buffer));
        await gl('glShaderSource', shader, 1, NAMES, 0);
        await gl('glCompileShader', shader);
        await gl('glGetShaderInfoLog', shader, LOG_BYTES, NAMES, LOG);
        log += new TextDecoder().decode(Uint8Array.from(on.read(LOG, LOG_BYTES))).split('\0')[0];
        await gl('glAttachShader', program, shader);
    }
    await gl('glLinkProgram', program);
    await gl('glGetProgramiv', program, GL.LINK_STATUS, NAMES);
    return { program, log, ok: on.read(NAMES, 1)[0] === 1 };
}

test('what a driver of Windows takes is compiled and drawn with', async t=>{
    const on = await side(true);
    t.after(()=>on.end());
    await begin(on);
    await on.gl('glVertexAttribPointer', 0, 3, GL.FLOAT, 0, 0, VERTICES);
    await on.gl('glEnableVertexAttribArray', 0);
    for (const [name, fragment, vertex = PLAIN] of TAKEN)
    {
        const { program, log, ok } = await linked(on, vertex, fragment);
        assert.ok(ok, `${name}: ${log}`);
        const { draws } = on.gpu.stats;
        await on.gl('glUseProgram', program);
        await on.gl('glDrawArrays', GL.TRIANGLES, 0, 3);
        await on.gl('wglSwapBuffers', HDC);
        await on.settled();
        assert.equal(on.gpu.stats.draws, draws + 1, `${name} is drawn`);
        // A sampler of whole numbers with no texture bound is read as a missing one, a word of it.
        assert.deepEqual(on.said.splice(0).filter((/** @type {string} */ one)=>
            !/as a missing one/.test(one)), [], name);
        assert.equal(await on.gl('glGetError'), 0, name);
    }
});

test('what the specification refuses is refused, and the log says why', async t=>{
    const on = await side(true);
    t.after(()=>on.end());
    await begin(on);
    for (const [name, why, fragment, vertex = PLAIN] of REFUSED)
    {
        const { log, ok } = await linked(on, vertex, fragment);
        assert.equal(ok, false, name);
        assert.match(log, why, name);
    }
});
