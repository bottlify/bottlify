/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { DIVISIONS, divideDraws } from './divide-draws.js';

const FORMAT = 'bgra8unorm';

/** A frame of four draws: shaded and fixed on a large viewport, fixed on a small, and the showing.
 * @param {string} how */
function frame(how){
    const gpu = createFakeDevice();
    const { device, queue } = gpu;
    const divide = divideDraws(device);
    const pipeline = (/** @type {string} */ entryPoint)=>{
        const code = `@vertex fn v() -> @builtin(position) vec4f { return vec4f(0.0); }
            @fragment fn ${entryPoint}() -> @location(0) vec4f { return vec4f(1.0); }`;
        const module = device.createShaderModule({ code });
        return device.createRenderPipeline({ layout: 'auto', vertex: { module, entryPoint: 'v' },
            fragment: { module, entryPoint, targets: [{ format: FORMAT }] } });
    };
    const [shaded, fixed, shown] = ['ps_main', 'post_shadePair', 'present'].map(pipeline);
    const view = device.createTexture({ size: [512, 512], format: FORMAT, usage: 16 }).createView();
    divide(how);
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({ colorAttachments: [
        { view, loadOp: 'clear', storeOp: 'store' }] });
    for (const [one, side] of [[shaded, 512], [fixed, 512], [fixed, 128], [shown, 512]])
    {
        pass.setViewport(0, 0, side, side, 0, 1);
        pass.setPipeline(one);
        pass.draw(3);
    }
    pass.end();
    queue.submit([encoder.finish()]);
    assert.deepEqual(gpu.errors, []);
    let entry = '';
    let inside = true;
    /** @type {string[]} */
    const drawn = [];
    for (const call of gpu.calls)
    {
        if (call.op === 'setPipeline')
        {
            entry = (call.pipeline ?? call.args[0]).descriptor.fragment.entryPoint;
        }
        inside = call.op === 'setScissorRect' ? call.rect[2] > 0 : inside;
        call.op === 'draw' && drawn.push(inside ? entry : 'none');
    }
    return drawn;
}

test('a part of the draws is left out or their pixels made one colour, never the showing', ()=>{
    const [P, F, S] = ['ps_main', 'post_shadePair', 'present'];
    /** @type {Record<string, string[]>} */
    const expected = { '': [P, F, F, S], 'no fixed': [P, S], 'flat fixed': [P, 'one', 'one', S],
        'flat shaded': ['one', F, F, S], flat: ['one', 'one', 'one', S], 'no small': [P, F, S],
        'no pixels': ['none', 'none', 'none', S] };
    assert.deepEqual(Object.keys(expected), Object.keys(DIVISIONS));
    for (const [how, drawn] of Object.entries(expected))
    {
        assert.deepEqual(frame(how), drawn, how);
    }
    assert.throws(()=>divideDraws(createFakeDevice().device)('half'), /divide: one of/);
});
