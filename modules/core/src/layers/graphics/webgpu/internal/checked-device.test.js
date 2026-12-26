/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDevice, takeRefusals } from './checked-device.fixture.js';

/** A layout of one buffer. */
const ONE_BUFFER = [{ binding: 0, visibility: 3, buffer: { type: 'uniform' } }];

const SIZE = { width: 4, height: 4 };

test('a submit that names a destroyed object, however it names it, is refused whole', ()=>{
    /** Each way a command names an object. @type {Record<string, (kit: any) => any>} */
    const ways = {
        attachment: ({ encoder, texture })=>encoder.beginRenderPass({ colorAttachments: [
            { view: texture.createView(), loadOp: 'load', storeOp: 'store' }] }),
        depth: ({ encoder, texture })=>encoder.beginRenderPass({ colorAttachments: [],
            depthStencilAttachment: { view: texture.createView() } }),
        'sampled texture': ({ pass, bind, texture })=>pass.setBindGroup(0,
            bind(texture.createView())),
        'bound buffer': ({ pass, bind, buffer })=>pass.setBindGroup(0, bind({ buffer })),
        vertices: ({ pass, buffer })=>pass.setVertexBuffer(0, buffer, 0),
        indices: ({ pass, buffer })=>pass.setIndexBuffer(buffer, 'uint16', 0),
        indirect: ({ pass, buffer })=>pass.drawIndirect(buffer, 0),
        'compute group': ({ encoder, bind, buffer })=>encoder.beginComputePass({})
            .setBindGroup(0, bind({ buffer })),
        'copied from': ({ encoder, buffer, other })=>
            encoder.copyBufferToBuffer(buffer, 0, other, 0, 16),
        'copied to': ({ encoder, buffer, other })=>
            encoder.copyBufferToBuffer(other, 0, buffer, 0, 16),
        'texture copy': ({ encoder, texture, buffer })=>encoder.copyTextureToBuffer({ texture },
            { buffer, bytesPerRow: 256 }, SIZE),
    };
    for (const [way, names] of Object.entries(ways))
    {
        for (const gone of ['neither', 'texture', 'buffer'])
        {
            const gpu = createFakeDevice();
            const { device, queue } = gpu;
            const texture = device.createTexture({ label: 'named', size: SIZE, usage: 0x1f,
                format: way === 'depth' ? 'depth32float' : 'rgba8unorm' });
            const buffer = device.createBuffer({ label: 'named', size: 1024, usage: 0x1ff });
            const other = device.createBuffer({ size: 1024, usage: 0x1ff });
            const target = device.createTexture({ size: SIZE, format: 'rgba8unorm', usage: 0x10 });
            const encoder = device.createCommandEncoder();
            const pass = encoder.beginRenderPass({ colorAttachments: [
                { view: target.createView(), loadOp: 'load', storeOp: 'store' }] });
            const bind = (/** @type {any} */ resource)=>device.createBindGroup({
                layout: device.createBindGroupLayout({ entries: ONE_BUFFER }),
                entries: [{ binding: 0, resource }] });
            names({ encoder, pass, bind, texture, buffer, other });
            const commands = encoder.finish();
            const kit = /** @type {Record<string, any>} */ ({ texture, buffer });
            kit[gone]?.destroy();
            const uses = { texture: 0, buffer: 0 };
            uses.texture = /attachment|depth|texture/.test(way) ? 1 : 0;
            uses.buffer = /attachment|depth|sampled/.test(way) ? 0 : 1;
            queue.submit([commands]);
            const refused = gone !== 'neither' && uses[/** @type {'texture'} */ (gone)] === 1;
            assert.deepEqual(takeRefusals(), refused ? ['submit: "named" is destroyed'] : [],
                `${way}, ${gone} destroyed`);
            assert.equal(gpu.count('submit'), refused ? 0 : 1);
        }
    }
});
