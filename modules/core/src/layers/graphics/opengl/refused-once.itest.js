/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the device refuses, or the core has no memory for, is that one call's loss: it is said, and
 * the program draws on. One of each kind is refused once, in the middle of a frame; the next frame
 * is whole, and what the program asks is answered.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';

process.env.BOTTLIFY_GL_MODELS = 'both';
// reference: the fixture holds the old renderer for other tests, and nothing here draws by it.
const { HDC, VERTICES, begin, side } = await import('./two-sides.fixture.js');

const [NAMES, TEXT, TEXELS, READ] = [0x3000, 0x9000, 0xc000, 0x18000];
const EDGE = 4;
/** What the device is asked through, and the calls refused on it. */
const KINDS = {
    device: ['createTexture', 'createBuffer', 'createBindGroup', 'createBindGroupLayout',
        'createPipelineLayout', 'createRenderPipeline', 'createShaderModule',
        'createCommandEncoder'],
    queue: ['writeBuffer', 'writeTexture', 'submit'],
    encoder: ['beginRenderPass', 'copyTextureToTexture', 'copyTextureToBuffer', 'finish'],
    pass: ['setPipeline', 'setBindGroup', 'setVertexBuffer', 'draw', 'drawIndexed', 'setViewport',
        'end'],
};

/** A program with something of each kind in a frame.
 * @param {import('node:test').TestContext} t */
async function program(t){
    const room = { most: Infinity };
    const on = await side(true, { room });
    t.after(()=>on.end());
    await begin(on);
    /** The call to refuse, and how often it was. */
    const refusing = { name: '', times: 0 };
    /** @param {any} object @param {string[]} names */
    const watched = (object, names)=>{
        for (const name of names)
        {
            const call = object[name];
            object[name] = /** @this {any} */ function(/** @type {any[]} */ ...args){
                if (refusing.name === name && refusing.times === 0)
                {
                    refusing.times++;
                    throw new TypeError(`${name} is refused`);
                }
                return call.apply(this, args);
            };
        }
        return object;
    };
    const { device } = on.gpu;
    watched(device, KINDS.device);
    watched(on.gpu.queue, KINDS.queue);
    const { createCommandEncoder } = device;
    device.createCommandEncoder = (/** @type {any} */ asked)=>{
        const encoder = watched(createCommandEncoder.call(device, asked), KINDS.encoder);
        const { beginRenderPass } = encoder;
        encoder.beginRenderPass = (/** @type {any} */ given)=>
            watched(beginRenderPass.call(encoder, given), KINDS.pass);
        return encoder;
    };
    const { gl } = on;
    on.write(NAMES, new Uint8Array(Uint16Array.of(0, 1, 2).buffer));
    let frames = 0;
    return { on, room, refusing,
        /** Draws of arrays, of indices, with a texture and a shader of the frame's own, a copy and
         * a read: what was read, and how many were drawn. */
        frame: async()=>{
            frames++;
            const { draws } = on.gpu.stats;
            await gl('glClear', GL.COLOR_BUFFER_BIT | GL.DEPTH_BUFFER_BIT);
            await gl('glVertexPointer', 3, GL.FLOAT, 0, VERTICES);
            await gl('glEnableClientState', GL.VERTEX_ARRAY);
            await gl('glDrawArrays', GL.TRIANGLES, 0, 3);
            const made = await gl('glCreateProgram');
            const shader = await gl('glCreateShader', GL.FRAGMENT_SHADER);
            on.write(TEXT, new TextEncoder().encode('uniform sampler2D t; void main(){'
                + ` gl_FragColor = texture2D(t, vec2(.5)) * ${frames}.; }\0`));
            on.write(NAMES + 16, new Uint8Array(Uint32Array.of(TEXT).buffer));
            await gl('glShaderSource', shader, 1, NAMES + 16, 0);
            await gl('glCompileShader', shader);
            await gl('glAttachShader', made, shader);
            await gl('glLinkProgram', made);
            await gl('glBindTexture', GL.TEXTURE_2D, frames);
            await gl('glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
            await gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, EDGE, EDGE, 0, GL.RGBA,
                GL.UNSIGNED_BYTE, TEXELS);
            await gl('glCopyImageSubData', frames, GL.TEXTURE_2D, 0, 0, 0, 0, frames, GL.TEXTURE_2D,
                0, 2, 2, 0, 2, 2, 1);
            await gl('glUseProgram', made);
            await gl('glDrawElements', GL.TRIANGLES, 3, GL.UNSIGNED_SHORT, NAMES);
            await gl('glCopyTexSubImage2D', GL.TEXTURE_2D, 0, 0, 0, 0, 0, EDGE, EDGE);
            await gl('glUseProgram', 0);
            await gl('glDrawArrays', GL.TRIANGLES, 3, 3);
            const read = gl('glReadPixels', 0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, READ);
            await gl('wglSwapBuffers', HDC);
            await on.settled();
            await read;
            return on.gpu.stats.draws - draws;
        } };
}

const WHOLE = 4;
for (const name of Object.values(KINDS).flat())
{
    test(`${name} refused once: a loss, and the next frame is whole`, async t=>{
        const { on, refusing, frame } = await program(t);
        assert.equal(await frame(), WHOLE);
        assert.deepEqual(on.said, []);
        refusing.name = name;
        await frame();
        assert.equal(refusing.times, 1, 'it was asked for');
        assert.ok(on.said.some((/** @type {string} */ one)=>one.includes(`${name} is refused`)),
            on.said.join('\n'));
        on.said.length = 0;
        assert.equal(await frame(), WHOLE);
        assert.equal(await frame(), WHOLE);
        assert.deepEqual(on.said, []);
        assert.equal(await on.gl('glGetError'), 0);
    });
}

test('the core stopped within a call: that call is lost, and those after it are made', async t=>{
    const { on, room, frame } = await program(t);
    assert.equal(await frame(), WHOLE);
    // So long a text has no place in what the core's heap holds, and it is given no more.
    const long = Array.from({ length: 900 }, (_, k)=>`float a${k} = float(${k}) * 2.;`).join('');
    const shader = await on.gl('glCreateShader', GL.FRAGMENT_SHADER);
    on.write(TEXT, new TextEncoder().encode(`void main(){ ${long} gl_FragColor = vec4(a1); }\0`));
    on.write(NAMES + 16, new Uint8Array(Uint32Array.of(TEXT).buffer));
    await on.gl('glShaderSource', shader, 1, NAMES + 16, 0);
    room.most = 0;
    await on.gl('glCompileShader', shader);
    await on.settled();
    room.most = Infinity;
    assert.ok(on.said.some((/** @type {string} */ one)=>/stopped the core/.test(one)),
        on.said.join('\n'));
    on.said.length = 0;
    assert.equal(await frame(), WHOLE);
    assert.equal(await frame(), WHOLE);
    assert.deepEqual(on.said, []);
});
