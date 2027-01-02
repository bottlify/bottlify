/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A call the graphics worker fails in is lost alone: what the program made before and makes after
 * is drawn, it is answered what it waits for, and the loss is told.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
// reference: the rule is the player's, over whichever device; the product's core is the second way.
import { deviceOn, emptied, openedWorker, rootOn, settle } from './played-root.fixture.js';

for (const rust of [false, true])
{
    test(`a frame the worker fails in is lost, and those after it are shown, drawn in ${
        rust ? 'Rust' : 'JavaScript'}`, async()=>{
        const gpu = createFakeDevice();
        const { scope, linking, served } = await openedWorker(gpu);
        linking.handlers.graphics.rust(rust);
        /** @type {string[]} */
        const told = [];
        const sender = rootOn(data=>scope.onmessage({ data }), { api: 'd3d9', options: {} }, {
            divergence: (_, detail, severity)=>void told.push(`${severity} ${detail}`) });
        /** Plays what was sent, and how many presents are still owed. */
        const played = async()=>{
            sender.flush();
            for (const until = performance.now() + 20_000; sender.behind() > 0
                && performance.now() < until;)
            {
                await settle();
            }
            return sender.behind();
        };
        try
        {
            const { frame, device } = deviceOn(sender);
            await frame();
            assert.equal(await played(), 0);
            const { submit } = gpu.queue;
            let thrown = 0;
            gpu.queue.submit = ()=>{
                thrown++;
                throw new TypeError('the browser refused it');
            };
            for (let lost = 0; lost < 12; lost++)
            {
                await frame();
                await played();
            }
            assert.ok(thrown >= 12, `${thrown} thrown`);
            gpu.queue.submit = submit;
            const before = gpu.of('submit').length;
            await frame();
            await frame();
            assert.equal(await played(), 0, `stopped: ${sender.stopped()}`);
            assert.equal(sender.stopped(), null);
            assert.ok(gpu.of('submit').length >= before);
            assert.equal(device.TestCooperativeLevel(), 0);
            // Each kind of call at its first and its tenth; JavaScript's device tells every submit.
            assert.ok(told.length > 0 && told.length <= (rust ? 6 : 18), told.join('\n'));
            assert.ok(told.every(one=>/^loss .*the browser refused it/.test(one)), told.join('\n'));
        }
        finally
        {
            sender.close();
            served.close();
            await linking.close();
            emptied();
        }
    });
}
