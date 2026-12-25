/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An assembly program is known by what it is and not by its name: a name is given again once
 * deleted, and contexts that share nothing each count their own.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';
import { createGlContext } from './context.js';
import { createGpuRenderer } from './gpu.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { testCache } from '../../cache/testing.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { glRun } from './run.fixture.js';

const TEXT_AT = 0x3000;
/** @param {string} colour  a constant's four components */
const fragment = colour=>`!!ARBfp1.0\nMOV result.color, {${colour}};\nEND`;

async function rig(){
    const cache = await testCache({ budget: 32 << 20 });
    const gpu = createFakeDevice();
    const backend = createBackend({ scratches: name=>cache.api.scratch(name),
        device: gpu.device, queue: gpu.queue, presentTo: ()=>{} });
    const renderer = createGpuRenderer({ backend,
        createSampler: descriptor=>({ kind: 'sampler', descriptor }),
        texelCache: /** @type {any} */ (cache.api.owner('texels')), divergence: ()=>{} });
    const context = ()=>{
        const bytes = new Uint8Array(0x10000);
        /** @type {any} */
        const gl = createGlContext({ run: glRun, holds: cache.api.hold,
            memory: { guest: portOver(bytes) }, gpu: renderer, divergence: ()=>{} });
        gl.attach({ width: 64, height: 32, doubleBuffered: true, depthBits: 24 });
        gl.glEnable(GL.FRAGMENT_PROGRAM_ARB);
        return { gl, load(/** @type {number} */ name, /** @type {string} */ text){
            bytes.set(new TextEncoder().encode(text), TEXT_AT);
            gl.glBindProgramARB(GL.FRAGMENT_PROGRAM_ARB, name);
            gl.glProgramStringARB(GL.FRAGMENT_PROGRAM_ARB, GL.PROGRAM_FORMAT_ASCII_ARB,
                text.length, TEXT_AT);
            assert.equal(gl.glGetError(), GL.NO_ERROR);
        } };
    };
    /** The pipeline of a draw made now. */
    const drawn = async(/** @type {any} */ gl)=>{
        gl.glBegin(GL.TRIANGLES);
        gl.glVertex3f(0, 0, 0);
        gl.glVertex3f(1, 0, 0);
        gl.glVertex3f(0, 1, 0);
        gl.glEnd();
        renderer.present(gl);
        await renderer.settled();
        // The last pass of a frame shows it, and is not the program's.
        const pipeline = gpu.of('setPipeline').map((/** @type {any} */ call)=>call.pipeline)
            .filter((/** @type {any} */ one)=>!/ShowVertex/.test(
                one.descriptor.vertex.module.descriptor.code)).at(-1);
        assert.ok(pipeline, 'the draw reached the device');
        return pipeline;
    };
    return { context, drawn };
}

test('a program loaded under the name of one deleted is drawn with, not the one before', async()=>{
    const { context, drawn } = await rig();
    const { gl, load } = context();
    load(1, fragment('1, 0, 0, 1'));
    const red = await drawn(gl);
    gl.glDeleteProgramsARB([1]);
    load(1, fragment('0, 0, 1, 1'));
    assert.notEqual(await drawn(gl), red);
});

test('programs of one name in contexts that share nothing are two', async()=>{
    const { context, drawn } = await rig();
    const [one, two] = [context(), context()];
    one.load(1, fragment('1, 0, 0, 1'));
    two.load(1, fragment('0, 0, 1, 1'));
    const red = await drawn(one.gl);
    assert.notEqual(await drawn(two.gl), red);
    assert.equal(await drawn(one.gl), red);
});
