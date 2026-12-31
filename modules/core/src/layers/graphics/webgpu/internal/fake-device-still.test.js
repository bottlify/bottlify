/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The fake device that holds nothing (`quiet` and `empty`) refuses what the recording one does,
 * and a standing frame makes nothing in it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../../../../tools/fixtures/allocation.mjs';
import { createFakeDevice } from './fake-device.fixture.js';

const FEATURES = ['texture-compression-bc'];
/** A run of numbers under a count, the same for a seed. @param {number} seed */
function chance(seed){
    let state = seed;
    return (/** @type {number} */ count)=>{
        state = Math.imul(state, 1103515245) + 12345 >>> 0;
        return (state >>> 8) % count;
    };
}

/** One frame of things a renderer asks, right and wrong, by the numbers `next` gives.
 * @param {ReturnType<typeof createFakeDevice>} gpu @param {(count: number) => number} next */
function frame(gpu, next){
    const { device, queue } = gpu;
    const of = (/** @type {any[]} */ list)=>list[next(list.length)];
    const size = ()=>of([{ width: 64, height: 64 }, [64, 64], { width: 32, height: 32 },
        { width: 64, height: 64, depthOrArrayLayers: 2 }]);
    const colour = [0, 1, 2].map(n=>device.createTexture({ size: size(), format: 'rgba8unorm',
        mipLevelCount: 2, usage: 0x10, label: `colour ${n}` }));
    const depths = ['depth24plus', 'depth24plus-stencil8'].map(format=>device.createTexture({
        size: { width: 64, height: 64 }, format, usage: 0x10, label: format }));
    const blocks = device.createTexture({ size: { width: 8, height: 8 },
        format: 'bc1-rgba-unorm', usage: of([3, 3, 1]), mipLevelCount: 2 });
    const viewOf = (/** @type {any} */ texture)=>texture.createView(of([undefined,
        { baseMipLevel: 0, mipLevelCount: 1 }, { baseMipLevel: 1, mipLevelCount: 1 },
        { aspect: 'depth-only' }, { aspect: 'stencil-only' }]));
    const buffers = [0, 1].map(()=>device.createBuffer({ size: 64, usage: 12 }));
    next(6) === 0 && buffers[1].destroy();
    const face = { compare: 'always', passOp: of(['keep', 'replace']) };
    const pipeline = ()=>({ descriptor: { vertex: { buffers: new Array(next(3)).fill({}) },
        depthStencil: of([undefined, { depthWriteEnabled: next(2) === 0, stencilFront: face,
            stencilWriteMask: of([undefined, 0]) }]) } });
    const encoders = [device.createCommandEncoder(), device.createCommandEncoder()];
    for (let pass = 0; pass < 4; pass++)
    {
        const encoder = of(encoders);
        const depthView = viewOf(of(depths));
        const only = next(3) === 0;
        const opened = encoder.beginRenderPass({
            colorAttachments: [of([null, { view: viewOf(of(colour)), loadOp: 'load' }]),
                ...next(3) === 0 ? [{ view: viewOf(of(colour)), loadOp: 'clear' }] : []],
            ...next(2) === 0 ? { depthStencilAttachment: { view: depthView, depthReadOnly: only,
                stencilReadOnly: next(3) === 0,
                ...only && next(5) > 0 ? {} : { depthLoadOp: 'load' } } } : {} });
        for (let step = 0; step < 6; step++)
        {
            of([()=>opened.setPipeline(pipeline()), ()=>opened.setVertexBuffer(next(2), buffers[0]),
                ()=>opened.setBindGroup(0, { entries: [{ binding: 0,
                    resource: of([{ buffer: buffers[0] }, viewOf(of([...colour, ...depths])),
                        depthView]) }] }),
                ()=>opened.draw(3), ()=>opened.setScissorRect(0, 0, 8, 8)])();
        }
        opened.end();
        of([()=>encoder.copyBufferToBuffer(buffers[0], 0, buffers[1], 0, of([16, 16, 18])),
            ()=>encoder.copyTextureToTexture({ texture: blocks, origin: { x: of([0, 2]), y: 0 } },
                { texture: blocks, mipLevel: 1 }, of([{ width: 4, height: 4 }, [2, 4]])),
            ()=>{}])();
    }
    queue.submit([encoders[1].finish(), encoders[0].finish()]);
}

test('the device that holds nothing refuses what the recording one does, word for word', ()=>{
    const still = createFakeDevice({ quiet: true, empty: true, features: FEATURES });
    const records = createFakeDevice({ features: FEATURES });
    /** @type {Set<string>} */
    const kinds = new Set();
    for (let seed = 1; seed <= 400; seed++)
    {
        const [before, was] = [still.errors.length, records.errors.length];
        frame(still, chance(seed));
        frame(records, chance(seed));
        const refused = still.errors.slice(before);
        assert.deepEqual(refused, records.errors.slice(was), `frame ${seed}`);
        refused.forEach(why=>kinds.add(why.replace(/\d+|\(.*?\)|"[^"]*"/g, '').slice(0, 24)));
        assert.deepEqual([still.stats.draws, still.stats.bindGroups, still.stats.submits],
            [records.stats.draws, records.stats.bindGroups, records.stats.submits]);
    }
    assert.equal(kinds.size, 11, `each rule was met: ${[...kinds].join('; ')}`);
});

test('a standing frame makes nothing in it', async()=>{
    const { device, queue, screen } = createFakeDevice({ quiet: true, empty: true });
    const target = device.createTexture({ size: { width: 64, height: 64 }, format: 'rgba8unorm',
        usage: 0x10 });
    const view = target.createView();
    const buffer = device.createBuffer({ size: 256, usage: 12 });
    const other = device.createBuffer({ size: 256, usage: 12 });
    const pipeline = device.createRenderPipeline({ vertex: { buffers: [{ arrayStride: 16,
        attributes: [] }] } });
    const group = device.createBindGroup({ entries: [{ binding: 0, resource: { buffer } }] });
    const descriptor = { colorAttachments: [{ view, loadOp: 'load' }] };
    const shown = { colorAttachments: [{ view: /** @type {any} */ (null), loadOp: 'load' }] };
    const bytes = new Uint8Array(256);
    /** @type {any[]} */
    const list = [null];
    const made = await bytesPerCall(()=>{
        const encoder = device.createCommandEncoder();
        queue.writeBuffer(buffer, 0, bytes);
        const pass = encoder.beginRenderPass(descriptor);
        pass.setPipeline(pipeline);
        pass.setVertexBuffer(0, buffer);
        for (let draw = 0; draw < 50; draw++)
        {
            pass.setBindGroup(0, group);
            pass.drawIndexed(3);
        }
        pass.end();
        shown.colorAttachments[0].view = screen.getCurrentTexture().createView();
        encoder.beginRenderPass(shown).end();
        encoder.copyBufferToBuffer(buffer, 0, other, 128, 64);
        list[0] = encoder.finish();
        queue.submit(list);
    }, { calls: 1000 });
    assert.ok(made < 1, `${made} bytes a frame`);
});

test('a texture read in the pass that draws into it is refused with both views named', ()=>{
    const { device, queue, errors } = createFakeDevice();
    const texture = device.createTexture({ label: 'one', size: { width: 8, height: 8 },
        format: 'rgba8unorm', usage: 0x14, mipLevelCount: 3 });
    const layout = device.createBindGroupLayout({ entries: [
        { binding: 4, visibility: 2, texture: {} }] });
    const level = (/** @type {number} */ at)=>
        texture.createView({ baseMipLevel: at, mipLevelCount: 1 });
    const refused = (/** @type {any} */ read, /** @type {any} */ drawn)=>{
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginRenderPass({ colorAttachments: [
            { view: drawn, loadOp: 'load', storeOp: 'store' }] });
        pass.setBindGroup(0, device.createBindGroup({ layout,
            entries: [{ binding: 4, resource: read }] }));
        pass.end();
        queue.submit([encoder.finish()]);
        return errors.splice(0).join();
    };
    assert.equal(refused(level(0), level(1)), '', 'a level made of the one above it');
    assert.match(refused(texture.createView(), level(1)), new RegExp('"one".* Drawn into: all of 1'
        + ' level from 1, layer 0, rgba8unorm; read at 4: all of 3 levels from 0, layer 0'));
});

test('a group binds what its entries named as it was made, the list filled again after', ()=>{
    for (const options of [{}, { quiet: true, empty: true }])
    {
        const { device, queue, errors } = createFakeDevice(options);
        const made = (/** @type {string} */ label)=>device.createTexture({ label,
            size: { width: 8, height: 8 }, format: 'rgba8unorm', usage: 0x14, mipLevelCount: 1 });
        const target = made('target').createView();
        const layout = device.createBindGroupLayout({ entries: [
            { binding: 0, visibility: 2, texture: {} }] });
        // One list and one entry for every group, as the backend has.
        const entry = { binding: 0, resource: made('read').createView() };
        const asked = { layout, entries: [entry] };
        const first = device.createBindGroup(asked);
        entry.resource = target;
        const second = device.createBindGroup(asked);
        const refused = [first, second].map(group=>{
            const encoder = device.createCommandEncoder();
            const pass = encoder.beginRenderPass({ colorAttachments: [
                { view: target, loadOp: 'load', storeOp: 'store' }] });
            pass.setBindGroup(0, group);
            pass.end();
            queue.submit([encoder.finish()]);
            return errors.splice(0).length > 0;
        });
        assert.deepEqual(refused, [false, true], JSON.stringify(options));
    }
});
