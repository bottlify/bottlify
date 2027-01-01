/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the graphics worker plays an API with is loaded when asked for (`apis.js`): the
 * page's debug switches, set before, hold for it, and what it would say of texels is
 * said of none.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FNV_OFFSET } from '../../../system/hash.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { serveGraphics } from './worker.js';

test('debug switches set before a renderer is loaded are its own once it is', async t=>{
    const gpu = createFakeDevice();
    /** @type {Record<string, Record<string, (...args: any[]) => any>>} */
    const handlers = {};
    const served = serveGraphics({ postMessage: ()=>{} }, { handlers, gpu: {
        requestAdapter: async()=>({ features: new Set(), info: {},
            requestDevice: async()=>Object.assign(gpu.device, { queue: gpu.queue }) }) } });
    t.after(()=>served.close());
    const { bring, debug, rust } = handlers.graphics;
    // The switches are the renderer's in JavaScript.
    rust(false);
    await debug({ dumpDigits: 7 });
    await debug({ srgb: false });
    const said = await debug({ devices: true });
    assert.equal(said.compressed, `0:0:${FNV_OFFSET.toString(16)}`);
    assert.deepEqual([said.compressedList, said.pixelList, said.images], [[], [], []]);
    const { dumpDigits, srgbHonoured } = await import('../d3d8/render.js');
    t.after(()=>{
        dumpDigits.value = 4;
        srgbHonoured.value = true;
    });
    assert.deepEqual([dumpDigits.value, srgbHonoured.value], [4, true], 'as it is made');
    await bring('d3d9');
    assert.deepEqual([dumpDigits.value, srgbHonoured.value], [7, false]);
    await debug({ dumpDigits: 2 });
    assert.equal(dumpDigits.value, 2, 'and one set after');
});

test('an API the worker does not play is refused by name', async()=>{
    /** @type {Record<string, Record<string, (...args: any[]) => any>>} */
    const handlers = {};
    const served = serveGraphics({ postMessage: ()=>{} }, { handlers, gpu: undefined });
    await assert.rejects(handlers.graphics.bring('glide'), /there is no glide/);
    served.close();
});
