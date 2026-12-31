/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A scene that stands still holds no more of the GPU later than it did: whatever of a buffer or a
 * texture a frame makes is destroyed by us as it is done with. One left to the collector keeps its
 * video memory until a collection, which in Safari may not come while a game plays.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PLACES, RESOURCES, layerOn } from './gpu-programs.fixture.js';

/** What has no `destroy`: made for a frame that changes nothing, it is left to the collector. */
const COLLECTED = ['createBindGroup', 'createSampler', 'createRenderPipeline',
    'createShaderModule', 'createBindGroupLayout'];
const SETTLED = 100;
const FRAMES = 400;

for (const where of PLACES)
{
    for (const [name, make] of Object.entries(RESOURCES))
    {
        test(`${name} on the ${where}: ${FRAMES} frames of one scene hold what ${SETTLED} did`,
            async t=>{
                const layer = await layerOn(t, where, []);
                /** @type {any} */
                const device = layer.gpu.device;
                let collected = 0;
                for (const kind of COLLECTED)
                {
                    const own = device[kind];
                    device[kind] = (/** @type {any[]} */ ...args)=>{
                        collected++;
                        return own.apply(device, args);
                    };
                }
                const program = make(layer);
                let turn = 0;
                const next = (/** @type {number} */ below)=>(turn++ * 7 + 3) % below;
                const kept = Array.from({ length: 9 }, ()=>program.make(next));
                /** @param {boolean} passing  one more made, drawn with and let go of */
                const frame = async passing=>{
                    turn = 0;
                    kept.forEach(one=>program.use(one, passing ? next : below=>1 % below));
                    if (passing)
                    {
                        const one = program.make(next);
                        program.use(one, next);
                        program.drop(one);
                    }
                    await program.show();
                };
                let before = { all: layer.held.all(), named: layer.held.named() };
                for (let shown = 1; shown <= FRAMES; shown++)
                {
                    await frame(true);
                    before = shown === SETTLED
                        ? { all: layer.held.all(), named: layer.held.named() } : before;
                }
                assert.ok(before.all.buffers.count + before.all.textures.count > 5, 'it draws');
                assert.deepEqual(layer.held.all(), before.all,
                    `held then: ${before.named}; and now: ${layer.held.named()}`);
                await frame(false);
                await frame(false);
                const made = collected;
                for (let shown = 0; shown < 20; shown++)
                {
                    await frame(false);
                }
                assert.equal(collected, made, 'a frame like the last makes nothing to collect');
            });
    }
}
