/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toHalf } from '../../../system/floats.js';
import { pickDraws, texelText } from './pick-draws.js';

/**
 * A device whose textures are one colour each: a draw puts its pipeline's there. A pass begins
 * with nothing set, and a draw without all it needs is an error, as on a GPU.
 */
function paintingDevice(){
    /** @type {string[]} */
    const errors = [];
    let passes = 0;
    const createCommandEncoder = ()=>{
        /** @type {(() => void)[]} */
        const work = [];
        return {
            work,
            beginRenderPass(/** @type {any} */ descriptor){
                passes++;
                const into = structuredClone(descriptor.colorAttachments.map(
                    (/** @type {any} */ one)=>({ loadOp: one.loadOp, clear: one.clearValue })));
                const textures = descriptor.colorAttachments.map(
                    (/** @type {any} */ one)=>one.view.texture);
                work.push(()=>textures.forEach((/** @type {any} */ texture,
                    /** @type {number} */ i)=>into[i].loadOp === 'clear'
                    && texture.texel.set(into[i].clear)));
                /** @type {Record<string, any>} */
                const set = {};
                let counting = false;
                const draw = ()=>{
                    const { pipeline, group, buffer, viewport } = set;
                    if (!pipeline || group?.offset !== 256 || !buffer || !viewport)
                    {
                        errors.push(`a draw with ${Object.keys(set)}`);
                        return;
                    }
                    work.push(()=>textures.forEach((/** @type {any} */ texture)=>
                        pipeline.paints && texture.texel.set(pipeline.paints)));
                };
                return {
                    setPipeline: (/** @type {any} */ pipeline)=>void (set.pipeline = pipeline),
                    setBindGroup: (/** @type {number} */ _, /** @type {any} */ group,
                        /** @type {Uint32Array} */ offsets, from = 0)=>
                        void (set.group = { group, offset: offsets[from] }),
                    setVertexBuffer: (/** @type {number} */ _, /** @type {any} */ buffer)=>
                        void (set.buffer = buffer),
                    setViewport: (/** @type {number[]} */ ...rect)=>void (set.viewport = rect),
                    beginOcclusionQuery: ()=>void (counting = true),
                    endOcclusionQuery: ()=>void (counting = false),
                    draw, drawIndexed: draw,
                    end: ()=>void (counting && errors.push('ended in a query')),
                };
            },
            copyTextureToBuffer: (/** @type {any} */ from, /** @type {any} */ to)=>work.push(
                ()=>to.buffer.bytes.set(from.texture.texel, to.offset)),
            copyBufferToBuffer: (/** @type {any} */ from, /** @type {number} */ at,
                /** @type {any} */ to, /** @type {number} */ _, /** @type {number} */ size)=>
                work.push(()=>to.bytes.set(from.bytes.subarray(at, at + size))),
            finish: ()=>work,
        };
    };
    const device = /** @type {any} */ ({
        createTexture: (/** @type {any} */ { size: [width, height], ...rest })=>{
            const texture = { width, height, sampleCount: 1, ...rest, texel: new Uint8Array(4),
                createView: ()=>({ texture }) };
            return texture;
        },
        createBuffer: ({ size = 0 })=>{
            const bytes = new Uint8Array(size);
            return { bytes, mapAsync: async()=>{}, getMappedRange: ()=>bytes.buffer,
                destroy(){} };
        },
        createCommandEncoder,
        queue: { submit: (/** @type {any[]} */ lists)=>
            lists.flat().forEach((/** @type {() => void} */ run)=>run()) },
    });
    return { device, errors, passes: ()=>passes };
}

const [RED, GREEN] = [[255, 0, 0, 255], [0, 255, 0, 255]];
const FRAME = { width: 64, height: 32 };

/** A device watched, and a frame of it: a scene, a pass that puts it on the screen. */
function program(){
    const gpu = paintingDevice();
    const { device } = gpu;
    const picker = pickDraws(device);
    const target = (/** @type {string} */ label, more = {})=>device.createTexture({ label,
        size: [64, 32], format: 'rgba8unorm', usage: 0x11, ...more });
    const [scene, screen, unreadable] = [target('scene'), target('screen'),
        target('samples', { sampleCount: 4 })];
    const offsets = Uint32Array.of(7, 7, 256);
    /** @param {any} encoder @param {any} texture @param {any[]} pipelines @param {boolean} query */
    const pass = (encoder, texture, pipelines, query = false)=>{
        const made = encoder.beginRenderPass({ label: `to ${texture.label}`, colorAttachments: [
            { view: texture.createView(), loadOp: 'clear', storeOp: 'store',
                clearValue: [0, 0, 0, 255] }] });
        made.setViewport(0, 0, 64, 32, 0, 1);
        made.setVertexBuffer(0, {});
        offsets[2] = 256;
        made.setBindGroup(0, {}, offsets, 2, 1);
        offsets[2] = 0;
        query && made.beginOcclusionQuery(0);
        for (const pipeline of pipelines)
        {
            made.setPipeline(pipeline);
            made.draw(3, 1, 0, 0);
        }
        query && made.endOcclusionQuery();
        made.end();
    };
    const frame = (query = false)=>{
        const encoder = device.createCommandEncoder();
        pass(encoder, scene, [{ label: 'wall', paints: RED }, { label: 'missed' },
            { label: 'lamp', paints: GREEN }], query);
        pass(encoder, unreadable, [{ label: 'wall', paints: RED }]);
        pass(encoder, screen, [{ label: 'show', paints: GREEN }]);
        device.queue.submit([encoder.finish()]);
        picker.presented(FRAME);
    };
    return { ...gpu, picker, frame };
}

test('the draws that painted a place are told in their order, and those that did not are not',
    async()=>{
        const { picker, frame, errors, passes } = program();
        frame();
        const plain = passes();
        const asked = picker.pick(10, 20);
        // The frame under way when it is asked is not whole.
        frame();
        assert.equal(passes(), plain * 2);
        frame();
        const { x, y, painted, unread } = await asked;
        assert.deepEqual([x, y], [10, 20]);
        assert.deepEqual(painted.map(one=>[one.pipeline, one.what, one.pass, one.from, one.to]), [
            ['wall', 'draw 3,1,0,0', 'to scene', '0 0 0 255', '255 0 0 255'],
            ['lamp', 'draw 3,1,0,0', 'to scene', '255 0 0 255', '0 255 0 255'],
            ['show', 'draw 3,1,0,0', 'to screen', '0 0 0 255', '0 255 0 255'],
        ]);
        assert.match(painted[0].target, /scene rgba8unorm 64x32$/);
        assert.equal(unread.length, 1);
        assert.match(unread[0], /samples/);
        assert.deepEqual(errors, []);
        const before = passes();
        frame();
        assert.equal(passes() - before, plain, 'and the next frame is left as it is');
    });

test('a pass is not ended inside an occlusion query: its draws are told as one', async()=>{
    const { picker, frame, errors } = program();
    const asked = picker.pick();
    frame();
    frame(true);
    const { x, y, painted } = await asked;
    assert.deepEqual([x, y], [32, 16], 'the centre');
    assert.equal(painted[0].what, 'draw 3,1,0,0; draw 3,1,0,0; draw 3,1,0,0');
    assert.deepEqual(errors, []);
});

test('one frame is taken at a time, and a program that shows none is said', async t=>{
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { picker } = program();
    const asked = picker.pick();
    await assert.rejects(picker.pick(), /already/);
    t.mock.timers.tick(10_000);
    await assert.rejects(asked, /no two frames were shown/);
});

test('a texel is read by its format, a NaN kept', ()=>{
    const at = new DataView(new ArrayBuffer(16));
    at.setUint32(0, 0x04030201, true);
    assert.equal(texelText('rgba8unorm', at), '1 2 3 4');
    assert.equal(texelText('bgra8unorm-srgb', at), '3 2 1 4');
    assert.equal(texelText('r16uint', at), '513');
    at.setInt8(1, -5);
    assert.equal(texelText('rg8snorm', at), '1 -5');
    [1, NaN, -2, 0.5].forEach((value, i)=>at.setUint16(i * 2, toHalf(value), true));
    assert.equal(texelText('rgba16float', at), '1 NaN -2 0.5');
    at.setFloat32(4, Infinity, true);
    at.setFloat32(0, 0.25, true);
    assert.equal(texelText('rg32float', at), '0.25 Infinity');
    at.setUint32(0, (1023 | 5 << 10 | 7 << 20 | 2 << 30) >>> 0, true);
    assert.equal(texelText('rgb10a2unorm', at), '1023 5 7 2');
    at.setUint32(0, (0x3c0 | 0x7e0 << 11 | 0x1c0 << 22) >>> 0, true);
    assert.equal(texelText('rg11b10ufloat', at), '1 NaN 0.5');
});
