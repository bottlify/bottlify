/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The pipelines of OpenGL in Rust: as many as a program's shaders and states ask for, each made
 * once, and no draw lost for want of a place. There were 512, and every draw that wanted another
 * was dropped for the rest of the run.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';

process.env.BOTTLIFY_GL_MODELS = 'both';
const { HDC, VERTICES, begin, side } = await import('./two-sides.fixture.js');

const [NAMES, TEXT] = [0x3000, 0xc000];
const COMBINATIONS = 2000;
/** @param {number} value */
const float = value=>new Uint32Array(Float32Array.of(value).buffer)[0];

/** A program with a triangle to draw, and what it had the device make.
 * @param {import('node:test').TestContext} t */
async function drawing(t){
    const room = { most: Infinity };
    const on = await side(true, { room });
    t.after(()=>on.end());
    await begin(on);
    const made = { pipelines: 0 };
    const { createRenderPipeline } = on.gpu.device;
    on.gpu.device.createRenderPipeline = (/** @type {any} */ descriptor)=>{
        made.pipelines++;
        return createRenderPipeline.call(on.gpu.device, descriptor);
    };
    await on.gl('glVertexPointer', 3, GL.FLOAT, 0, VERTICES);
    await on.gl('glEnableClientState', GL.VERTEX_ARRAY);
    return { on, made, room,
        /** A frame of one draw: whether it was drawn, and what it had made. */
        frame: async()=>{
            const before = { draws: on.gpu.stats.draws, pipelines: made.pipelines };
            await on.gl('glDrawArrays', GL.TRIANGLES, 0, 3);
            await on.gl('wglSwapBuffers', HDC);
            await on.settled();
            return { drawn: on.gpu.stats.draws > before.draws,
                made: made.pipelines - before.pipelines };
        } };
}
/** @param {any} on @param {number} k  a state no other number gives */
const offset = async(on, k)=>{
    await on.gl('glEnable', GL.POLYGON_OFFSET_FILL);
    await on.gl('glPolygonOffset', float(-1 - k / 64), float(-k));
};
/** @param {any} on @param {number} name @param {string} text */
const program = async(on, name, text)=>{
    await on.gl('glEnable', GL.VERTEX_PROGRAM_ARB);
    await on.gl('glBindProgramARB', GL.VERTEX_PROGRAM_ARB, name);
    on.write(TEXT, new TextEncoder().encode(text));
    await on.gl('glProgramStringARB', GL.VERTEX_PROGRAM_ARB, GL.PROGRAM_FORMAT_ASCII_ARB,
        text.length, TEXT);
};
const SAME = '!!ARBvp1.0\nMOV result.position, vertex.position;\nEND';

test('2000 states in one context are drawn each, and made once', async t=>{
    const { on, made, frame } = await drawing(t);
    for (const again of [false, true])
    {
        for (let k = 0; k < COMBINATIONS; k++)
        {
            await offset(on, k);
            assert.deepEqual(await frame(), { drawn: true, made: again ? 0 : 1 }, `state ${k}`);
        }
    }
    assert.equal(made.pipelines, COMBINATIONS);
    assert.deepEqual(on.said, []);
});

test('where the memory has no room for more the old ones go, said, and each is drawn', async t=>{
    const { on, made, room, frame } = await drawing(t);
    await frame();
    // Less than a second table takes.
    room.most = 900_000;
    for (let k = 0; k < COMBINATIONS; k++)
    {
        await offset(on, k);
        assert.equal((await frame()).drawn, true, `state ${k}`);
    }
    await offset(on, COMBINATIONS - 1);
    assert.deepEqual(await frame(), { drawn: true, made: 0 }, 'the last ones are kept');
    assert.equal(made.pipelines, COMBINATIONS + 1);
    assert.ok(on.said.some(one=>/no room for another pipeline/.test(one)), on.said.join());
});

test('1000 programs at once are drawn with each, and one text is one program', async t=>{
    const { on, made, frame } = await drawing(t);
    for (let k = 1; k <= 1000; k++)
    {
        await program(on, k * 7919,
            `!!ARBvp1.0\nADD result.position, vertex.position, {${k}};\nEND`);
        assert.deepEqual(await frame(), { drawn: true, made: 1 }, `program ${k}`);
    }
    for (let k = 1; k <= 1000; k++)
    {
        await on.gl('glBindProgramARB', GL.VERTEX_PROGRAM_ARB, k * 7919);
        assert.deepEqual(await frame(), { drawn: true, made: 0 }, `program ${k} again`);
    }
    await program(on, 1, SAME);
    await frame();
    for (let k = 0; k < 20; k++)
    {
        if (k % 2)
        {
            on.write(NAMES, new Uint8Array(Uint32Array.of(1).buffer));
            await on.gl('glDeleteProgramsARB', 1, NAMES);
        }
        await program(on, 1, SAME);
        assert.deepEqual(await frame(), { drawn: true, made: 0 }, 'the same text, given again');
    }
    assert.equal(made.pipelines, 1001);
    assert.equal(await on.gl('glGetError'), 0);
    assert.deepEqual(on.said, []);
});

/** Two stages compiled, linked and put in use, as a level's loading does.
 * @param {any} on @param {string} colour @param {number} [location]  of the vertices */
const linked = async(on, colour, location = 0)=>{
    const made = await on.gl('glCreateProgram');
    for (const [stage, text] of /** @type {const} */ ([
        [GL.VERTEX_SHADER, 'attribute vec4 at; void main(){ gl_Position = at; }'],
        [GL.FRAGMENT_SHADER, `uniform vec4 u; void main(){ gl_FragColor = u+vec4(${colour}); }`]]))
    {
        const shader = await on.gl('glCreateShader', stage);
        on.write(TEXT, new TextEncoder().encode(`${text}\0`));
        on.write(NAMES, new Uint8Array(Uint32Array.of(TEXT).buffer));
        await on.gl('glShaderSource', shader, 1, NAMES, 0);
        await on.gl('glCompileShader', shader);
        await on.gl('glAttachShader', made, shader);
        await on.gl('glDeleteShader', shader);
    }
    on.write(TEXT, new TextEncoder().encode('at\0'));
    await on.gl('glBindAttribLocation', made, location, TEXT);
    await on.gl('glLinkProgram', made);
    await on.gl('glUseProgram', made);
    return made;
};

test('a program of GLSL made again of the same texts makes no pipeline again', async t=>{
    const { on, made, frame } = await drawing(t);
    await on.gl('glVertexAttribPointer', 0, 3, GL.FLOAT, 0, 0, VERTICES);
    await on.gl('glEnableVertexAttribArray', 0);
    await linked(on, '0.5');
    assert.deepEqual(await frame(), { drawn: true, made: 1 });
    for (let k = 0; k < 20; k++)
    {
        const again = await linked(on, '0.5');
        assert.deepEqual(await frame(), { drawn: true, made: 0 }, `made again, ${k}`);
        await on.gl('glUseProgram', 0);
        await on.gl('glDeleteProgram', again);
    }
    // Another text, and the same with its vertices elsewhere, are others.
    await linked(on, '0.25');
    assert.deepEqual(await frame(), { drawn: true, made: 1 }, 'another text');
    await on.gl('glVertexAttribPointer', 3, 3, GL.FLOAT, 0, 0, VERTICES);
    await on.gl('glEnableVertexAttribArray', 3);
    await linked(on, '0.5', 3);
    assert.equal((await frame()).made, 1, 'its vertices elsewhere');
    assert.equal(made.pipelines, 3);
    assert.equal(await on.gl('glGetError'), 0);
    assert.deepEqual(on.said, []);
});

test('a window of another size, and a target of one, have the pipelines there are', async t=>{
    const { on, frame } = await drawing(t);
    const own = await linked(on, 'gl_FragCoord.y');
    await on.gl('glVertexAttribPointer', 0, 3, GL.FLOAT, 0, 0, VERTICES);
    await on.gl('glEnableVertexAttribArray', 0);
    assert.deepEqual(await frame(), { drawn: true, made: 1 });
    await on.gl('glGenFramebuffers', 1, NAMES);
    await on.gl('glBindFramebuffer', 0x8d40, 1);
    /** @type {number[]} */
    const made = [];
    for (const size of [8, 32, 64])
    {
        await on.gl('glBindTexture', GL.TEXTURE_2D, size);
        await on.gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, size, size, 0, GL.RGBA,
            GL.UNSIGNED_BYTE, 0);
        await on.gl('glFramebufferTexture2D', 0x8d40, 0x8ce0, GL.TEXTURE_2D, size, 0);
        made.push((await frame()).made);
    }
    assert.deepEqual(made, [1, 0, 0], 'the first has no depth, the others are as it');
    await on.gl('glBindFramebuffer', 0x8d40, 0);
    on.shape.height = 24;
    assert.deepEqual(await frame(), { drawn: true, made: 0 }, 'the window taller');
    assert.ok(own);
});
