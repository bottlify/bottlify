/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDevice } from '../../modules/core/src/layers/graphics/webgpu/internal/fake-device.fixture.js';
import { KINDS, differencesText, watchDraws } from './draw-differences.mjs';

/** A device with two of everything a draw is made of. */
function scene(){
    const { device } = createFakeDevice({ quiet: true });
    const { found, begin } = watchDraws({ device });
    const module = (/** @type {string} */ label)=>device.createShaderModule({ code: '', label });
    const buffer = ()=>device.createBuffer({ size: 4096, usage: 0x78 });
    const view = ()=>device.createTexture({ size: [4, 4], format: 'rgba8unorm', usage: 0x14 })
        .createView();
    const layout = device.createBindGroupLayout({ entries: [
        { binding: 0, visibility: 3, buffer: { type: 'uniform', hasDynamicOffset: true } },
        { binding: 1, visibility: 2, texture: {} }, { binding: 2, visibility: 2, sampler: {} },
        { binding: 3, visibility: 2, buffer: { type: 'read-only-storage' } }] });
    const shaders = [module('one'), module('two')];
    /** @type {any} */
    const BASE = { shader: 0, stride: 16, blend: undefined, writeMask: 15, depthCompare: 'less',
        stencilReadMask: 255, cullMode: 'none', depthBias: 0, format: 'rgba8unorm' };
    const pipeline = (/** @type {any} */ given)=>{
        const p = { ...BASE, ...given };
        return device.createRenderPipeline({ layout: 'auto',
            vertex: { module: shaders[p.shader], entryPoint: 'v', buffers: [{ arrayStride: p.stride,
                attributes: [] }] },
            fragment: { module: shaders[p.shader], entryPoint: 'f', targets: [{ format: p.format,
                blend: p.blend, writeMask: p.writeMask }] },
            primitive: { topology: 'triangle-list', cullMode: p.cullMode },
            depthStencil: { format: 'depth24plus-stencil8', depthCompare: p.depthCompare,
                depthWriteEnabled: true, stencilReadMask: p.stencilReadMask,
                depthBias: p.depthBias } });
    };
    return { device, found, begin, pipeline, buffer, view, layout };
}

test('a kind that alone changes between two draws is the one named, and nothing where none does',
    ()=>{
        const { device, found, pipeline, buffer, view, layout } = scene();
        const [one, two, storage, other] = [buffer(), buffer(), buffer(), buffer()];
        const views = [view(), view()];
        const samplers = [{ kind: 'sampler' }, { kind: 'sampler' }];
        const targets = [view(), view()];
        /** @type {any} */
        const first = { pipeline: {}, vertex: one, at: 0, index: one, view: 0, sampler: 0, block: 0,
            storage, scissor: 4, viewport: 4, reference: 0, constant: 0, target: 0 };
        /** @type {Record<string, any>} */
        const changes = { shaders: { pipeline: { shader: 1 } }, 'vertex layout': { pipeline:
            { stride: 32 } }, blend: { pipeline: { blend: { color: {}, alpha: {} } } },
        'colour mask': { pipeline: { writeMask: 7 } },
        depth: { pipeline: { depthCompare: 'equal' } },
        stencil: { pipeline: { stencilReadMask: 1 } }, 'cull and topology': { pipeline:
            { cullMode: 'back' } }, 'depth bias': { pipeline: { depthBias: 2 } },
        'target formats': { pipeline: { format: 'bgra8unorm' } },
        'vertices: another buffer': { vertex: two }, 'vertices: another offset': { at: 64 },
        'index buffer': { index: two }, textures: { view: 1 }, samplers: { sampler: 1 },
        'uniform blocks': { block: 256 }, 'other buffers': { storage: other },
        scissor: { scissor: 2 }, viewport: { viewport: 2 }, 'stencil reference': { reference: 3 },
        'blend constant': { constant: 1 }, target: { target: 1 } };
        assert.deepEqual(Object.keys(changes), [...KINDS], 'every kind has its case here');
        const encoder = device.createCommandEncoder();
        const draw = (/** @type {any} */ d)=>{
            const pass = encoder.beginRenderPass({ colorAttachments: [{ view: targets[d.target],
                loadOp: 'load', storeOp: 'store' }] });
            pass.setPipeline(pipeline(d.pipeline));
            pass.setBindGroup(0, device.createBindGroup({ layout, entries: [
                { binding: 0, resource: { buffer: one, size: 256 } },
                { binding: 1, resource: views[d.view] },
                { binding: 2, resource: samplers[d.sampler] },
                { binding: 3, resource: { buffer: d.storage } }] }), [d.block]);
            pass.setVertexBuffer(0, d.vertex, d.at);
            pass.setIndexBuffer(d.index, 'uint16');
            pass.setScissorRect(0, 0, d.scissor, 4);
            pass.setViewport(0, 0, d.viewport, 4, 0, 1);
            pass.setStencilReference(d.reference);
            pass.setBlendConstant([d.constant, 0, 0, 0]);
            pass.drawIndexed(3);
            pass.end();
        };
        draw(first);
        for (const [kind, change] of Object.entries(changes))
        {
            const was = new Map(found.rows);
            draw({ ...first, ...change });
            // Shaders come with the pipeline's own modules; each other change comes alone.
            assert.equal(found.rows.get(kind), (was.get(kind) ?? 0) + 1, kind);
            draw(first);
            assert.equal(found.rows.get(kind), (was.get(kind) ?? 0) + 2, `${kind}, and back`);
        }
        draw(first);
        assert.equal(found.rows.get('nothing but the vertices or indices drawn'), 1);
        assert.equal(found.draws, KINDS.length * 2 + 1);
        assert.deepEqual([found.bindings, found.bindingsChanged], [found.draws, 2]);
    });

test('the text names the shares, and says where nothing was compared', ()=>{
    const { found, begin } = scene();
    assert.match(differencesText(found), /not measured/);
    found.draws = 4;
    found.kinds.set('textures', 3);
    found.rows.set('textures', 3).set('nothing but the vertices or indices drawn', 1);
    found.bindings = 8;
    found.bindingsChanged = 3;
    found.many.set('1 of 2', 3);
    const said = differencesText(found);
    assert.match(said, /75\.0% {2}textures\n/);
    assert.match(said, /25\.0% 100\.0% {2}nothing but/);
    assert.match(said, /2\.0 a draw, 37\.5% of them others/);
    begin();
    assert.match(differencesText(found), /not measured/);
});
