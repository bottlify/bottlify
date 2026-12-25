/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the renderer waits for of a device that is lost before it answers: the graphics thread
 * reads no more of the program's calls till then, so one never let go of stops the program.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from '../opengl/constants.js';
import { createGlContext } from '../opengl/context.js';
import { createGpuRenderer } from '../opengl/gpu.js';
import { glRun } from '../opengl/run.fixture.js';
import { roomy, testScratch } from '../../cache/testing.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { createBackend } from './backend.js';
import { createFakeDevice } from './internal/fake-device.fixture.js';

const NEVER = new Promise(()=>{});

/** A context on a device that is lost when told, and counts what passed. */
function rig(){
    /** @type {any} */
    const gpu = createFakeDevice({ occlusionSamples: ()=>7 });
    /** @type {(info: { reason: string, message: string }) => void} */
    let lose = ()=>{};
    gpu.device.lost = new Promise(resolve=>{
        lose = resolve;
    });
    const backend = createBackend({ scratches: testScratch, device: gpu.device,
        queue: gpu.queue, presentTo: ()=>{} });
    /** @type {{ detail: string, severity: string | undefined }[]} */
    const said = [];
    const renderer = createGpuRenderer({ backend,
        createSampler: descriptor=>({ kind: 'sampler', descriptor }),
        divergence: (detail, severity)=>said.push({ detail, severity }) });
    const bytes = new Uint8Array(0x10000);
    /** @type {any} */
    const context = createGlContext({ run: glRun, holds: roomy.api.hold,
        memory: { guest: portOver(bytes) }, gpu: renderer, divergence: ()=>{} });
    context.attach({ width: 64, height: 32, doubleBuffered: true, depthBits: 24 });
    const draw = ()=>{
        context.glBegin(GL.TRIANGLES);
        [[0, 0], [8, 0], [8, 8]].forEach(([x, y])=>context.glVertex2f(x, y));
        context.glEnd();
    };
    return { gpu, renderer, context, said, draw, lose };
}

/** Whether `promise` settles within some turns. @param {Promise<any> | null} promise */
const settles = promise=>Promise.race([Promise.resolve(promise).then(()=>true, ()=>true),
    new Promise(resolve=>setTimeout(resolve, 200, false))]);

for (const reason of ['unknown', undefined])
{
    test(`a frame whose pipeline never comes is let go of once the device is lost (${reason})`,
        async()=>{
            const r = rig();
            r.gpu.device.createRenderPipelineAsync = ()=>NEVER;
            r.draw();
            r.renderer.present(r.context);
            r.draw();
            const waited = r.renderer.settled();
            assert.equal(await settles(waited), false, 'the device owes the pipeline');
            r.lose(/** @type {any} */ ({ reason, message: 'gone' }));
            assert.equal(await settles(waited), true);
            const lost = r.said.filter(one=>one.severity === 'loss');
            assert.ok(lost.some(one=>/GPU was lost/.test(one.detail)), JSON.stringify(r.said));
            // One asked for after it is not waited for either.
            r.renderer.present(r.context);
            assert.equal(await settles(r.renderer.settled()), true);
        });
}

test('a query\'s count that never comes is answered once the device is lost, and said', async()=>{
    const r = rig();
    const make = r.gpu.device.createBuffer;
    r.gpu.device.createBuffer = (/** @type {any} */ descriptor)=>{
        const buffer = make(descriptor);
        // The mapping of what is read back, the count.
        if ((descriptor.usage & 1) !== 0)
        {
            buffer.mapAsync = ()=>NEVER;
        }
        return buffer;
    };
    const [query] = r.context.glGenQueries(1);
    r.context.glBeginQuery(GL.SAMPLES_PASSED, query);
    r.draw();
    r.context.glEndQuery(GL.SAMPLES_PASSED);
    r.renderer.present(r.context);
    await settles(r.renderer.settled());
    const available = ()=>r.context.glGetQueryObject(query, GL.QUERY_RESULT_AVAILABLE);
    assert.equal(Number(available()), 0, 'the device owes the count');
    r.lose({ reason: 'unknown', message: 'gone' });
    await settles(NEVER);
    assert.equal(Number(available()), 1);
    assert.ok(r.said.some(one=>one.severity === 'loss' && /count did not come/.test(one.detail)),
        JSON.stringify(r.said));
});

test('a shader whose messages never come is let go of once the device is lost', async()=>{
    const r = rig();
    const make = r.gpu.device.createShaderModule;
    r.gpu.device.createShaderModule = (/** @type {any} */ descriptor)=>({ ...make(descriptor),
        getCompilationInfo: ()=>NEVER });
    r.draw();
    r.renderer.present(r.context);
    const waited = r.renderer.settled();
    assert.equal(await settles(waited), false);
    r.lose({ reason: 'unknown', message: 'gone' });
    assert.equal(await settles(waited), true);
});

test('uploads whose end never comes are said, and let go of once the device is lost', async()=>{
    /** @type {any} */
    const gpu = createFakeDevice();
    /** @type {(info: { reason: string, message: string }) => void} */
    let lose = ()=>{};
    gpu.device.lost = new Promise(resolve=>{
        lose = resolve;
    });
    gpu.queue.onSubmittedWorkDone = ()=>NEVER;
    /** @type {string[]} */
    const late = [];
    const backend = createBackend({ scratches: testScratch, device: gpu.device,
        queue: gpu.queue, presentTo: ()=>{}, uploadsAtMost: 64, answersLateAfter: 50,
        late: detail=>late.push(detail) });
    backend.uploadTexture({ texture: gpu.device.createTexture({ size: [8, 8], usage: 6,
        format: 'rgba8unorm' }), width: 8, height: 8, bytesPerRow: 32, rows: 8, mipLevel: 0,
    data: new Uint8Array(256), format: 'rgba8unorm' });
    const room = backend.uploadRoom();
    assert.equal(await settles(room), false, 'more is under way than may be');
    assert.match(late.join(), /owed the end of the uploads/);
    lose({ reason: 'unknown', message: 'gone' });
    assert.equal(await settles(room), true);
});

test('a pipeline kept for a frame that is not shown yet is refused with nobody unheard', async()=>{
    /** @type {unknown[]} */
    const unheard = [];
    const hear = (/** @type {unknown} */ why)=>unheard.push(why);
    process.on('unhandledRejection', hear);
    try
    {
        const r = rig();
        r.gpu.device.createComputePipelineAsync = ()=>NEVER;
        const name = r.context.glCreateProgram();
        const shader = r.context.glCreateShader(GL.COMPUTE_SHADER);
        r.context.glShaderSource(shader, [`#version 430
layout(local_size_x = 1) in; layout(std430, binding = 0) buffer Out { uint word; };
void main() { word = 1u; }`]);
        r.context.glCompileShader(shader);
        r.context.glAttachShader(name, shader);
        r.context.glLinkProgram(name);
        assert.deepEqual(r.context.glGetProgramiv(name, GL.LINK_STATUS), [1],
            r.context.glGetProgramInfoLog(name));
        r.context.glUseProgram(name);
        r.context.glDispatchCompute(1, 1, 1);
        await settles(NEVER);
        r.lose({ reason: 'unknown', message: 'gone' });
        await settles(NEVER);
        assert.deepEqual(unheard, []);
    }
    finally
    {
        process.off('unhandledRejection', hear);
    }
});
