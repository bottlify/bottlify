/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a draw is recorded from lies in records the next draw fills again. These draws differ in
 * nothing but what such a record holds, in one frame: each has to reach the device as its own.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';
import { createGlContext } from './context.js';
import { createGpuRenderer } from './gpu.js';
import { GLSL_BLOCK_BINDING } from './glsl-wgsl.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { roomy, testScratch } from '../../cache/testing.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { glRun } from './run.fixture.js';

function rig(){
    const gpu = createFakeDevice();
    const backend = createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
        presentTo: ()=>{} });
    const renderer = createGpuRenderer({ backend,
        createSampler: descriptor=>({ kind: 'sampler', descriptor }) });
    /** @type {any} */
    const gl = createGlContext({ run: glRun, holds: roomy.api.hold, gpu: renderer,
        memory: { guest: portOver(new Uint8Array(0x10000)) } });
    gl.attach({ width: 64, height: 32, doubleBuffered: true, depthBits: 24 });
    const draw = ()=>{
        gl.glBegin(GL.TRIANGLES);
        gl.glVertex2f(0, 0);
        gl.glVertex2f(1, 0);
        gl.glVertex2f(0, 1);
        gl.glEnd();
    };
    /** Each draw's pipeline and its first group's entries, the frame's copy out left off. */
    const drawn = async()=>{
        assert.equal(gl.glGetError(), GL.NO_ERROR);
        renderer.present(gl);
        await renderer.settled();
        const draws = [];
        let [pipeline, entries] = [(null), /** @type {any[]} */ ([])];
        for (const call of gpu.calls)
        {
            pipeline = call.op === 'setPipeline' ? call.pipeline : pipeline;
            entries = call.op === 'setBindGroup' && call.index === 0 ? call.group.entries : entries;
            if (call.op === 'draw' || call.op === 'drawIndexed')
            {
                draws.push({ pipeline, entries });
            }
        }
        return draws;
    };
    return { gpu, gl, draw, drawn };
}

test('draws lit by one light, by two and by one again are of two pipelines', async()=>{
    const { gl, draw, drawn } = rig();
    gl.glEnable(GL.LIGHTING);
    gl.glEnable(GL.LIGHT0);
    draw();
    gl.glEnable(GL.LIGHT0 + 1);
    draw();
    gl.glDisable(GL.LIGHT0 + 1);
    draw();
    const [one, two, again] = await drawn();
    assert.notEqual(one.pipeline, two.pipeline, 'the second light is in the shader');
    assert.equal(again.pipeline, one.pipeline, 'and the first pipeline is found again');
});

test('draws of one uniform block at other ranges read each its own', async()=>{
    const { gl, draw, drawn } = rig();
    const program = gl.glCreateProgram();
    for (const [kind, source] of [[GL.VERTEX_SHADER, `
#extension GL_ARB_uniform_buffer_object : enable
layout(std140) uniform Moved { vec4 by; };
void main(){ gl_Position = gl_Vertex + by; }`],
    [GL.FRAGMENT_SHADER, 'void main(){ gl_FragColor = vec4(1.0); }']])
    {
        const shader = gl.glCreateShader(kind);
        gl.glShaderSource(shader, [source]);
        gl.glCompileShader(shader);
        gl.glAttachShader(program, shader);
    }
    gl.glLinkProgram(program);
    gl.glUseProgram(program);
    const [name] = gl.glGenBuffersARB(1);
    gl.glBindBufferARB(GL.UNIFORM_BUFFER, name);
    gl.glBufferDataARB(GL.UNIFORM_BUFFER, 1024, 0x1000, GL.STATIC_DRAW);
    for (const offset of [512, 0, 256])
    {
        gl.glBindBufferRange(GL.UNIFORM_BUFFER, 0, name, offset, 16);
        draw();
    }
    const offsets = (await drawn()).slice(0, 3).map(({ entries })=>
        entries.find(one=>one.binding === GLSL_BLOCK_BINDING)?.resource.offset);
    assert.deepEqual(offsets, [512, 0, 256]);
});

test('a framebuffer object whose texture is given another size draws into the new one', async()=>{
    const { gpu, gl, draw, drawn } = rig();
    const [name] = gl.glGenTextures(1);
    gl.glBindTexture(GL.TEXTURE_2D, name);
    /** @param {number} side */
    const give = side=>gl.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, side, side, 0, GL.RGBA,
        GL.UNSIGNED_BYTE, null);
    give(16);
    gl.bindFramebuffer(GL.FRAMEBUFFER, gl.glGenFramebuffers(1)[0], false);
    gl.framebufferTexture(GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D, name, 0);
    draw();
    give(32);
    draw();
    await drawn();
    const sides = gpu.of('beginRenderPass').map((/** @type {any} */ call)=>
        call.descriptor.colorAttachments[0]?.view.texture.descriptor.size)
        .map((/** @type {any} */ size)=>size.width ?? size[0]);
    assert.deepEqual(sides.filter((/** @type {number} */ side)=>side === 16 || side === 32),
        [16, 32]);
});

test('an image unit whose texture is let go holds none', ()=>{
    const { gl } = rig();
    const [name] = gl.glGenTextures(1);
    gl.glBindTexture(GL.TEXTURE_2D, name);
    gl.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA8, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE, null);
    gl.glBindImageTexture(2, name, 0, 0, 0, GL.READ_ONLY, GL.RGBA8);
    assert.equal(gl.side.imageUnits()[2]?.texture.name, name);
    gl.glBindImageTexture(2, 0, 0, 0, 0, GL.READ_ONLY, GL.RGBA8);
    assert.equal(gl.side.imageUnits()[2], null);
});

test('each of a frame\'s draws has the uniform set before it, wherever its page lies in the'
    + ' buffer', async()=>{
    const { gpu, gl, draw, drawn } = rig();
    const program = gl.glCreateProgram();
    for (const [kind, source] of [
        [GL.VERTEX_SHADER, 'uniform vec4 by; void main(){ gl_Position = gl_Vertex + by; }'],
        [GL.FRAGMENT_SHADER, 'void main(){ gl_FragColor = vec4(1.0); }']])
    {
        const shader = gl.glCreateShader(kind);
        gl.glShaderSource(shader, [source]);
        gl.glCompileShader(shader);
        gl.glAttachShader(program, shader);
    }
    gl.glLinkProgram(program);
    gl.glUseProgram(program);
    const by = gl.glGetUniformLocation(program, 'by');
    const DRAWS = 5000;
    for (let turn = 0; turn < DRAWS; turn++)
    {
        gl.uniform(by, 1, [turn + 0.5, 0, 0, 0], 'f', 4);
        draw();
    }
    await drawn();
    // A block's bytes are read as the frame was submitted: all of its pages went before it.
    const values = new Set();
    let past = 0;
    for (const call of gpu.of('setBindGroup'))
    {
        for (const { range, offset, size } of call.resolved)
        {
            const first = range && size >= 16 ? new Float32Array(range.slice(0, 4).buffer)[0] : 0;
            if (first % 1 === 0.5)
            {
                values.add(first);
                past = Math.max(past, offset);
            }
        }
    }
    assert.equal(values.size, DRAWS, 'every draw\'s own value is in a block it was given');
    assert.ok(past > 2 ** 20, `past the first page, a megabyte: ${past}`);
});
