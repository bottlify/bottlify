/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What draws on this thread's own GPU device (`parts/webgpu.js`) comes with the device: not
 * with a machine that has none, and by the time the call that asked for one answers.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apiCode } from './api-code.js';
import { createGraphicsModule } from './module.js';
import { graphicsWin32 } from './win32.fixture.js';
import { createFixture } from './vulkan/fixture.js';
import {
    VkApplicationInfo, VkDeviceCreateInfo, VkDeviceQueueCreateInfo, VkInstanceCreateInfo,
} from './vulkan/structs.js';
import { VkResult } from './vulkan/constants.js';
import { createFakeDevice } from './webgpu/internal/checked-device.fixture.js';
import { testCache } from '../cache/testing.fixture.js';
import { testLog } from '../log/testing.fixture.js';
import { withPointers } from '../memory/pointers.fixture.js';

test('a device opened when a program asks for one brings what draws on it', async()=>{
    const cache = await testCache({ budget: 64 << 20, segmentBytes: 16 << 20 });
    /** @type {Record<string, any>} */
    const apis = {
        memory: withPointers({ readBytes: (/** @type {number} */ _at,
            /** @type {number} */ length)=>new Uint8Array(length), writeBytes: ()=>{} }),
        win32: graphicsWin32(),
        kernel: { pumpMemory: ()=>0, onThreadEnd: ()=>{} },
        bridge: { callGuest: ()=>Promise.resolve(0), callerThread: ()=>null },
        cache: cache.api,
        log: await testLog(),
    };
    const gpu = createFakeDevice();
    /** @type {any} */ (gpu.device).features = new Set();
    const graphics = createGraphicsModule();
    const api = await graphics.create({ device: { openDevice: async()=>gpu.device,
        presentTo: ()=>{} } }, /** @type {any} */ ({
        requireApi: (/** @type {string} */ name)=>apis[name] }));
    assert.equal(apiCode.has('webgpu'), false, 'a machine with no device has none of it');
    assert.throws(()=>api.backend(), /no GPU device/);

    await apiCode.load('vulkan');
    const f = createFixture({ make: ({ guest })=>api.create('vulkan', { guest }) });
    const out = f.out();
    assert.equal(f.call('vkCreateInstance', f.put(VkInstanceCreateInfo, {
        pApplicationInfo: f.put(VkApplicationInfo, { apiVersion: 0 }),
    }), 0, out), VkResult.SUCCESS);
    const [instance, count] = [f.u32(out), f.out()];
    f.guest.set32(count, 1);
    assert.equal(f.call('vkEnumeratePhysicalDevices', instance, count, out), VkResult.SUCCESS);
    assert.equal(await f.call('vkCreateDevice', f.u32(out), f.put(VkDeviceCreateInfo, {
        queueCreateInfoCount: 1,
        pQueueCreateInfos: f.put(VkDeviceQueueCreateInfo, {
            queueCount: 1, pQueuePriorities: f.u32s([0x3f800000]),
        }),
    }), 0, out), VkResult.SUCCESS);
    assert.equal(typeof api.backend().beginFrame, 'function');
    await graphics.dispose();
});
