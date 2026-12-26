/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    DEPTH_READ_GROUP, DEPTH_WRITE_SHADER, MAX_GROUPS, depthReadGrid, depthReadShader,
    depthReadValues, depthWriteBuffer,
} from './depth.js';
import { createBackend } from '../backend.js';
import { createFakeDevice } from './checked-device.fixture.js';
import { testScratch } from '../../../cache/testing.fixture.js';

test('a read covers every texel, in rows of groups a grid takes', ()=>{
    assert.deepEqual(depthReadGrid(640 * 480), [4800, 1, 1]);
    assert.deepEqual(depthReadGrid(1), [1, 1, 1]);
    const many = 4096 * 4096;
    const grid = depthReadGrid(many);
    assert.ok(grid[0] <= MAX_GROUPS);
    assert.ok(grid[0] * grid[1] * DEPTH_READ_GROUP >= many);
    // The shader numbers a texel by the same rows.
    assert.match(depthReadShader(false),
        new RegExp(`id\\.y \\* ${MAX_GROUPS * DEPTH_READ_GROUP}u`));
    assert.doesNotMatch(depthReadShader(false), /stencilTexture/);
    assert.match(depthReadShader(true), /words\[count \+ i\] = textureLoad\(stencilTexture/);
});

test('the words of a write are the width, the count, the depths and the stencils', ()=>{
    const { words, depths, stencils } = depthWriteBuffer(2, 4, true);
    depths.set([0.5, 1, 0, 0.25]);
    assert.ok(stencils);
    stencils.set([1, 2, 3, 4]);
    assert.deepEqual([...words.subarray(0, 2)], [2, 4]);
    assert.deepEqual([...new Float32Array(words.buffer, 8, 4)], [0.5, 1, 0, 0.25]);
    assert.deepEqual([...words.subarray(6)], [1, 2, 3, 4]);
    assert.equal(depthWriteBuffer(2, 2, false).words.length, 4,
        'no stencil, no words for it');
    assert.match(DEPTH_WRITE_SHADER, /words\[2u \+ words\[1\] \+ texelOf\(position\)\]/);
    // And a read's words, back: the depths, then a stencil a word.
    const bytes = new Uint8Array(new Uint32Array([
        ...new Uint32Array(Float32Array.of(0.25, 1).buffer), 7, 0x1ff]).buffer);
    const values = depthReadValues(bytes, 2, true);
    assert.deepEqual([...values.depths], [0.25, 1]);
    assert.deepEqual(values.stencils && [...values.stencils], [7, 0xff]);
    assert.equal(values.depths.buffer, bytes.buffer);
    assert.equal(values.stencils?.buffer, bytes.buffer);
    assert.equal(values.stencils?.byteOffset, values.depths.byteLength);
    const plain = depthReadValues(bytes.subarray(4, 8), 1, false);
    assert.equal(plain.depths[0], 1);
    assert.equal(plain.depths.byteOffset, 4);
    assert.equal(plain.stencils, null);
});

test('depth reads respect offsets and the end of the supplied range', ()=>{
    const words = new Uint32Array(14);
    words.set([1, 2, 3, 4, 5, 0x106], 7);
    words[13] = 0xdeadbeef;
    const values = depthReadValues(new Uint8Array(words.buffer, 4, 48), 6, true);
    assert.deepEqual(values.stencils, Uint8Array.of(1, 2, 3, 4, 5, 6));
    assert.equal(words[13], 0xdeadbeef);
    const odd = new Uint8Array(9);
    odd.set(new Uint8Array(Float32Array.of(0.25, 0.75).buffer), 1);
    assert.deepEqual(depthReadValues(odd.subarray(1), 2, false).depths,
        Float32Array.of(0.25, 0.75));
    assert.throws(()=>depthReadValues(odd.subarray(1, 5), 2, false), RangeError);
});

test('the backend reads a depth texture through its depth aspect, and its stencil through its'
    + ' own, and writes one by a pass over the depth alone, a bit of stencil a draw', async()=>{
    const gpu = createFakeDevice();
    const backend = createBackend({ scratches: testScratch,
        device: gpu.device, queue: gpu.queue, presentTo: ()=>{},
        now: ()=>0 });
    const surface = backend.createSurface({ width: 4, height: 2, format: 'depth24plus-stencil8',
        label: 'depth', usage: 0x10 | 0x04 });
    const built = await backend.depthPipelines('depth24plus-stencil8');
    assert.equal(built, await backend.depthPipelines('depth24plus-stencil8'), 'built once');
    assert.equal(built.write.bits.length, 8);
    const masks = gpu.of('createRenderPipeline')
        .map(call=>call.descriptor.depthStencil?.stencilWriteMask)
        .filter(mask=>mask !== undefined);
    assert.deepEqual(masks, [0, 1, 2, 4, 8, 16, 32, 64, 128], 'the depth, then a bit each');

    const frame = backend.beginFrame();
    const read = frame.readDepth(surface, built);
    frame.writeDepth(surface, depthWriteBuffer(4, 8, true).words, built);
    frame.end();
    const views = gpu.of('createView').filter(call=>call.texture === surface.texture)
        .map(call=>call.view.viewDescriptor?.aspect ?? 'all');
    assert.ok(views.includes('depth-only') && views.includes('stencil-only'));
    const dispatched = gpu.of('dispatchWorkgroups');
    assert.deepEqual(dispatched.map(call=>call.grid), [[1, 1, 1]]);
    const pass = gpu.of('beginRenderPass').find(call=>call.descriptor.label === 'depth-write');
    assert.ok(pass);
    assert.deepEqual(pass.descriptor.colorAttachments, []);
    assert.equal(pass.descriptor.depthStencilAttachment.depthLoadOp, 'load');
    assert.equal(pass.descriptor.depthStencilAttachment.stencilLoadOp, 'clear');
    const values = await read();
    assert.equal(values.depths.length, 8);
    assert.equal(values.depths.byteLength + values.stencils.byteLength, 40);
    assert.equal(values.stencils.byteOffset, values.depths.byteOffset + 32);
    values.release();
    backend.dispose();
    assert.equal(values.stencils?.length, 8);
});

test('depth consumers see mapped words and release staging even on failure', async()=>{
    const gpu = createFakeDevice();
    const backend = createBackend({ scratches: testScratch,
        device: gpu.device, queue: gpu.queue, presentTo: ()=>{}, now: ()=>0 });
    const surface = backend.createSurface({ width: 2, height: 1, format: 'depth24plus-stencil8',
        label: 'depth', usage: 0x14 });
    const built = await backend.depthPipelines('depth24plus-stencil8');
    for (const fail of ['none', 'consume', 'map'])
    {
        const frame = backend.beginFrame();
        let calls = 0;
        let unmapped = 0;
        const read = frame.readDepth(surface, built,
            (/** @type {Float32Array} */ depths, /** @type {Uint8Array} */ stencils)=>{
                calls++;
                assert.equal(depths.buffer, staging.bytes.buffer);
                assert.equal(stencils.buffer, staging.bytes.buffer);
                assert.equal(unmapped, 0);
                assert.deepEqual([...depths], [0.25, 0.75]);
                assert.deepEqual([...stencils], [42, 255]);
                if (fail === 'consume')
                {
                    throw new Error('consume');
                }
            });
        const staging = gpu.of('createBuffer').at(-1)?.createBuffer;
        frame.end();
        new Float32Array(staging.bytes.buffer, 0, 2).set([0.25, 0.75]);
        new Uint32Array(staging.bytes.buffer, 8, 2).set([42, 511]);
        staging.unmap = ()=>unmapped++;
        if (fail === 'map')
        {
            staging.mapAsync = async()=>{ throw new Error('map'); };
        }
        if (fail === 'none')
        {
            await read();
        }
        else
        {
            await assert.rejects(read(), new RegExp(fail));
        }
        assert.equal(calls, fail === 'map' ? 0 : 1);
        assert.equal(unmapped, calls);
        assert.ok(staging.destroyed);
    }
    backend.dispose();
});

test('unaligned stencil reads reuse the mapping without touching guard bytes', ()=>{
    for (const offset of [1, 2, 3])
    {
        for (const count of [0, 1, 2, 9])
        {
            const size = count * 8;
            const data = new Uint8Array(offset + size + 8).fill(0xa7);
            const view = new DataView(data.buffer, offset, size);
            for (let i = 0; i < count; i++)
            {
                view.setFloat32(i * 4, i / 8, true);
                view.setUint32(count * 4 + i * 4, 0xff00 + i, true);
            }
            const result = depthReadValues(data.subarray(offset), count, true);
            assert.ok(result.stencils);
            assert.equal(result.stencils.length, count);
            assert.equal(result.depths.length, count);
            if (count)
            {
                assert.equal(result.depths.buffer, data.buffer);
                assert.equal(result.stencils.buffer, data.buffer);
                assert.equal(result.depths.byteOffset % 4, 0);
            }
            for (let i = 0; i < count; i++)
            {
                assert.equal(result.depths[i], i / 8);
                assert.equal(result.stencils[i], i);
            }
            assert.ok(data.subarray(0, offset).every(value=>value === 0xa7));
            assert.ok(data.subarray(offset + size).every(value=>value === 0xa7));
        }
    }
});

test('retained depth reads keep only the live planes after unmap, including tiny mappings',
    async()=>{
        const gpu = createFakeDevice();
        const backend = createBackend({ scratches: testScratch,
            device: gpu.device, queue: gpu.queue, presentTo: ()=>{}, now: ()=>0 });
        for (const format of ['depth32float', 'depth24plus-stencil8'])
        {
            const surface = backend.createSurface({ width: 1, height: 1, format,
                label: 'depth', usage: 0x14 });
            const built = await backend.depthPipelines(format);
            const frame = backend.beginFrame();
            const read = frame.readDepth(surface, built);
            const staging = gpu.of('createBuffer').at(-1)?.createBuffer;
            frame.end();
            new Uint32Array(staging.bytes.buffer).set([0x80000000, 0x1234]);
            staging.unmap = ()=>staging.bytes.fill(0);
            const values = await read();
            assert.ok(staging.destroyed);
            assert.equal(values.depths[0], -0);
            assert.equal(values.depths.byteLength + (values.stencils?.byteLength ?? 0),
                built.stencil ? 5 : 4);
            assert.equal(values.stencils?.[0], built.stencil ? 0x34 : undefined);
            values.release();
        }
        backend.dispose();
    });

test('overlapping retained depth reads have separate scratch until release or disposal', async()=>{
    const gpu = createFakeDevice();
    let live = 0;
    const backend = createBackend({ device: gpu.device, queue: gpu.queue, presentTo: ()=>{},
        scratches: name=>{
            if (name !== 'webgpu/depth-read')
            {
                return testScratch(name);
            }
            const room = testScratch(name);
            live++;
            return { bytes: length=>room.bytes(length), shown: ()=>room.shown(), release: ()=>{
                room.release();
                live--;
            } };
        } });
    const surface = backend.createSurface({ width: 1, height: 1, format: 'depth32float',
        label: 'depth', usage: 0x14 });
    const built = await backend.depthPipelines('depth32float');
    /** @param {number} depth */
    const take = async depth=>{
        const frame = backend.beginFrame();
        const read = frame.readDepth(surface, built);
        const staging = gpu.of('createBuffer').at(-1)?.createBuffer;
        frame.end();
        new Float32Array(staging.bytes.buffer)[0] = depth;
        return read();
    };
    const first = await take(0.25);
    const second = await take(0.75);
    assert.equal(live, 2);
    assert.equal(first.depths[0], 0.25);
    assert.equal(second.depths[0], 0.75);
    first.release();
    first.release();
    assert.equal(live, 1);
    backend.dispose();
    second.release();
    assert.equal(live, 0);
});
