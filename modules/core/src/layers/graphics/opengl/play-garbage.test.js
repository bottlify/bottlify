/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a program that plays leaves for the collector beside its draws (`draw-garbage.test.js`):
 * the calls that set state in pairs, a program put in use and a copy of the frame into a texture.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { GL } from './constants.js';
import { createGlContext } from './context.js';
import { createGpuRenderer } from './gpu.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { roomy, testScratch } from '../../cache/testing.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { bytesMadeIn } from './allocation-by-file.fixture.js';
import { glRun } from './run.fixture.js';

/** A context that draws triangles of a buffer. */
function rig(){
    const fake = createFakeDevice({ quiet: true, empty: true });
    const backend = createBackend({ scratches: testScratch, device: fake.device,
        queue: fake.queue, presentTo: ()=>{} });
    const renderer = createGpuRenderer({ backend,
        createSampler: (/** @type {any} */ descriptor)=>({ descriptor }),
        texelCache: roomy.api.owner('texels'), holds: roomy.api.hold });
    const guest = portOver(new Uint8Array(16 << 20));
    const gl = /** @type {any} */ (createGlContext({ run: glRun, holds: roomy.api.hold,
        gpu: renderer, memory: { guest } }));
    gl.attach({ width: 64, height: 64, doubleBuffered: true, depthBits: 24 });
    gl.glBindBufferARB(GL.ARRAY_BUFFER, 1);
    gl.glBufferDataARB(GL.ARRAY_BUFFER, 1 << 16, 0x1000, GL.STATIC_DRAW);
    gl.glEnableClientState(GL.VERTEX_ARRAY);
    gl.glVertexPointer(3, GL.FLOAT, 20, 0);
    const shown = async()=>{
        renderer.present(gl);
        await renderer.settled();
    };
    return { gl, shown };
}

// Set a few times a frame, it is long run as V8 first compiles it, where a list taken apart
// makes an iterator and its answers.
test('a polygon mode set makes nothing, before its code is optimised', async t=>{
    const { gl } = rig();
    const CALLS = 3000;
    setFlagsFromString('--no-opt');
    setFlagsFromString('--no-maglev');
    t.after(()=>{
        setFlagsFromString('--opt');
        setFlagsFromString('--maglev');
    });
    const made = await bytesMadeIn('/opengl/', ()=>{
        for (let turn = 0; turn < CALLS; turn++)
        {
            gl.glPolygonMode(turn % 3 === 0 ? GL.FRONT : turn % 3 === 1 ? GL.BACK
                : GL.FRONT_AND_BACK, turn % 2 === 0 ? GL.LINE : GL.FILL);
        }
    }, { named: ['glPolygonMode'] });
    // A number read back from the state's floats is one on V8's heap; an iterator is 145 bytes.
    assert.ok(made / CALLS < 16, `${made / CALLS} bytes a call`);
    gl.glPolygonMode(GL.FRONT_AND_BACK, GL.FILL);
    gl.glPolygonMode(GL.BACK, GL.LINE);
    assert.deepEqual([...gl.glGetIntegerv(GL.POLYGON_MODE)], [GL.FILL, GL.LINE]);
});

test('a program put in use makes nothing', async()=>{
    const { gl } = rig();
    const programs = [0, 1].map(()=>{
        const program = gl.glCreateProgram();
        for (const [kind, source] of /** @type {[number, string][]} */ ([
            [GL.VERTEX_SHADER, 'void main(){ gl_Position = gl_Vertex; }'],
            [GL.FRAGMENT_SHADER, 'void main(){ gl_FragColor = vec4(1.0); }']]))
        {
            const shader = gl.glCreateShader(kind);
            gl.glShaderSource(shader, [source]);
            gl.glCompileShader(shader);
            gl.glAttachShader(program, shader);
        }
        gl.glLinkProgram(program);
        return program;
    });
    const made = await bytesMadeIn('opengl/context-glsl.js', ()=>{
        for (let turn = 0; turn < 3000; turn++)
        {
            gl.glUseProgram(programs[turn % 2]);
        }
    });
    assert.equal(gl.glGetError(), GL.NO_ERROR);
    assert.ok(made / 3000 < 8, `${made / 3000} bytes a call`);
});

test('a copy of the frame into a texture makes no record of what it reads', async()=>{
    const { gl, shown } = rig();
    gl.glBindTexture(GL.TEXTURE_2D, 1);
    gl.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 64, 64, 0, GL.RGBA, GL.UNSIGNED_BYTE, null);
    const made = await bytesMadeIn('/opengl/gpu.js', async()=>{
        for (let frame = 0; frame < 200; frame++)
        {
            gl.glDrawArrays(GL.TRIANGLES, 0, 3);
            gl.glCopyTexSubImage2D(GL.TEXTURE_2D, 0, 0, 0, 0, 0, 64, 64);
            await shown();
        }
    }, { named: ['sourceOf', 'copyToTexture'] });
    assert.equal(made, 0);
});
