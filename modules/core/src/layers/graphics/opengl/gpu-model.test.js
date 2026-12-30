/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';
import { createGlContext } from './context.js';
import { createGpuRenderer } from './gpu.js';
import { createModelRenderer } from './gpu-model.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { roomy, testScratch } from '../../cache/testing.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { glRun } from './run.fixture.js';
import { ByteWindow } from '../internal/guest-span.js';
import { bytesMadeIn } from './allocation-by-file.fixture.js';

/**
 * A context over one memory whose every read is logged, on the renderer
 * given.
 *
 * @param {Uint8Array} bytes @param {any} renderer
 */
function contextOn(bytes, renderer){
    /** @type {string[]} */
    const reads = [];
    // Record a client range at preflight. The real renderer also consumes
    // those bytes during upload, sometimes again after its index scan, whole or a field at a time.
    /** @type {{ at: number, end: number }[]} */
    let checked = [];
    /** @param {number} at @param {number} length */
    const note = (at, length)=>{
        const known = checked.some(one=>at >= one.at && at + length <= one.end);
        known || reads.push(`${at}+${length}`);
        return known;
    };
    /** @param {number} at @param {number} length */
    const read = (at, length)=>{
        note(at, length);
        return bytes.subarray(at, at + length);
    };
    const guest = portOver(bytes, { readBytes: read, window: read });
    guest.assertRange = (at, length)=>{
        note(at, length) || checked.push({ at, end: at + length });
    };
    /** @type {any} */
    const context = createGlContext({
        run: glRun,
        holds: roomy.api.hold,
        memory: { guest },
        gpu: {
            ...renderer,
            /** @param {any[]} args */
            drawArrays(...args){
                try
                {
                    return renderer.drawArrays(...args);
                }
                finally
                {
                    checked = [];
                }
            },
        },
        keepPrimitives: true,
    });
    context.attach({ width: 64, height: 32, doubleBuffered: true, depthBits: 24 });
    return { context, reads };
}

function realRenderer(){
    const gpu = createFakeDevice();
    const backend = createBackend({ scratches: testScratch,
        device: gpu.device, queue: gpu.queue, presentTo: ()=>{} });
    return createGpuRenderer({ backend, createSampler: ()=>({}) });
}

/** The program's memory: positions, colours and indices where the draws below look. */
function memory(){
    const bytes = new Uint8Array(0x4000);
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < 64; i++)
    {
        view.setFloat32(0x100 + i * 12, i, true);
        view.setFloat32(0x104 + i * 12, i * 2, true);
        view.setFloat32(0x108 + i * 12, 0, true);
        view.setUint32(0x800 + i * 4, 0xff00ff00 | i, true);
    }
    [7, 3, 9, 4, 5, 6].forEach((index, i)=>view.setUint32(0x1000 + i * 4, index, true));
    [2, 0, 1].forEach((index, i)=>view.setUint16(0x1100 + i * 2, index, true));
    return bytes;
}

/**
 * The draws a context is put through: client arrays, client indices, a
 * buffer object alone and beside a client array, an element buffer, a lit
 * draw, a stride the device cannot bind, a deleted buffer object.
 *
 * @param {any} context
 */
function draws(context){
    context.glEnableClientState(GL.VERTEX_ARRAY);
    context.glVertexPointer(3, GL.FLOAT, 12, 0x100);
    context.glDrawArrays(GL.TRIANGLES, 3, 6);
    // Indices as a part of a source, and a ring's copy named by address: read from where
    // they begin, the bytes before them reaching other vertices.
    const records = Uint8Array.of(60, 0, 50, 0, 2, 0, 0, 0, 1, 0);
    context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_SHORT, new ByteWindow(records, 4, 6));
    context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_SHORT,
        { at: 0x1100, copy: records, from: 4 });
    context.glEnableClientState(GL.COLOR_ARRAY);
    context.glColorPointer(4, GL.UNSIGNED_BYTE, 4, 0x800);
    context.glDrawElements(GL.TRIANGLES, 6, GL.UNSIGNED_INT, 0x1000);
    context.glDrawElements(GL.TRIANGLE_STRIP, 3, GL.UNSIGNED_SHORT, 0x1100);

    const [vertices, elements] = context.glGenBuffersARB(2);
    context.glBindBufferARB(GL.ARRAY_BUFFER, vertices);
    context.glBufferDataARB(GL.ARRAY_BUFFER, 64 * 12, 0x100, GL.STATIC_DRAW);
    context.glVertexPointer(3, GL.FLOAT, 12, 0);
    context.glBindBufferARB(GL.ARRAY_BUFFER, 0);
    context.glDrawElements(GL.TRIANGLES, 6, GL.UNSIGNED_INT, 0x1000);
    context.glDisableClientState(GL.COLOR_ARRAY);
    context.glDrawArrays(GL.TRIANGLES, 0, 3);
    context.glBindBufferARB(GL.ELEMENT_ARRAY_BUFFER, elements);
    context.glBufferDataARB(GL.ELEMENT_ARRAY_BUFFER, 24, 0x1000, GL.STATIC_DRAW);
    context.glDrawElements(GL.TRIANGLES, 6, GL.UNSIGNED_INT, 0);
    context.glBindBufferARB(GL.ELEMENT_ARRAY_BUFFER, 0);

    context.glEnable(GL.LIGHTING);
    context.glDrawArrays(GL.TRIANGLES, 0, 3);
    context.glDisable(GL.LIGHTING);

    context.glBindBufferARB(GL.ARRAY_BUFFER, 0);
    context.glVertexPointer(3, GL.SHORT, 6, 0x100);
    context.glDrawArrays(GL.TRIANGLES, 0, 3);

    context.glBindBufferARB(GL.ARRAY_BUFFER, vertices);
    context.glVertexPointer(3, GL.FLOAT, 12, 0);
    context.glBindBufferARB(GL.ARRAY_BUFFER, 0);
    context.glDeleteBuffersARB([vertices]);
    context.glDrawArrays(GL.TRIANGLES, 0, 3);
}

test('a context on the model renderer takes the draws gpu.js takes and reads what it reads', ()=>{
    const real = contextOn(memory(), realRenderer());
    const model = contextOn(memory(), createModelRenderer());
    draws(real.context);
    draws(model.context);
    assert.ok(real.context.submittedPrimitives.length > 0,
        'some draws were assembled on the processor');
    assert.deepEqual(model.context.submittedPrimitives, real.context.submittedPrimitives);
    assert.deepEqual(model.reads, real.reads);
    assert.ok(real.reads.includes(`${0x100 + 3 * 12}+${6 * 12}`),
        'the client vertices a draw reaches were read');
});

test('the model renderer counts a frame only after attach', ()=>{
    const model = createModelRenderer();
    const context = {};
    assert.equal(model.present(context), false);
    model.attach(context);
    assert.equal(model.present(context), true);
    assert.equal(model.diagnostics().frames, 1);
});

test('a client-array draw on the model renderer makes no record of its slots, bounds or reads',
    async()=>{
        const bytes = memory();
        const context = /** @type {any} */ (createGlContext({ run: glRun,
            holds: roomy.api.hold, memory: { guest: portOver(bytes) },
            gpu: /** @type {any} */ (createModelRenderer()) }));
        context.attach({ width: 64, height: 32, doubleBuffered: true, depthBits: 24 });
        context.glEnableClientState(GL.VERTEX_ARRAY);
        context.glVertexPointer(3, GL.FLOAT, 12, 0x100);
        context.glEnableClientState(GL.COLOR_ARRAY);
        context.glColorPointer(4, GL.UNSIGNED_BYTE, 4, 0x800);
        const drawMany = ()=>{
            for (let n = 0; n < 2000; n++)
            {
                context.glDrawElements(GL.TRIANGLES, 6, GL.UNSIGNED_INT, 0x1000);
            }
        };
        // Warm: what compiling and tiering the loop makes is not the draws'.
        for (let round = 0; round < 3; round++)
        {
            drawMany();
        }
        const made = await bytesMadeIn(['opengl/gpu-model.js', 'opengl/gpu-layout.js'], drawMany,
            { windows: 5 });
        // A copy of the slots, the range, the reads and the bounds, each draw's own: 480 KB.
        assert.ok(made < 16384, `${made} bytes for 2000 draws`);
    });
