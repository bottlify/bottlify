/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countWork, drewPast, refusedInRust, sentEarly } from './gpu-work.js';

test('a device\'s passes, submits and writes are counted, and reach it as they were made', ()=>{
    /** @type {any[][]} */
    const made = [];
    /** One encoder handed out again, as a stand-in may. */
    const encoder = { beginRenderPass(/** @type {any} */ descriptor){
        assert.equal(this, encoder);
        made.push(['pass', descriptor]);
        return 'a pass';
    }, copyBufferToTexture(/** @type {any[]} */ ...args){
        assert.equal(this, encoder);
        made.push(['copy', ...args]);
    } };
    const device = { createCommandEncoder: ()=>encoder, queue: {
        submit: (/** @type {any[]} */ ...args)=>void made.push(['submit', ...args]),
        writeBuffer: (/** @type {any[]} */ ...args)=>void made.push(['write', ...args]),
        writeTexture: (/** @type {any[]} */ ...args)=>void made.push(['texture', ...args]) } };
    const told = countWork(device);
    for (let k = 0; k < 2; k++)
    {
        assert.equal(/** @type {any} */ (device.createCommandEncoder()).beginRenderPass(k),
            'a pass');
    }
    /** @type {any} */ (device.createCommandEncoder()).copyBufferToTexture(
        { bytesPerRow: 1024, rowsPerImage: 256 }, 'a texture', [256, 200, 2]);
    device.queue.submit([1]);
    // Counted in bytes: elements of a typed array, bytes of a buffer.
    device.queue.writeBuffer('b', 0, new Float32Array(1 << 18), 0, 1 << 17);
    device.queue.writeBuffer('b', 4, new ArrayBuffer(1 << 19));
    device.queue.writeTexture('t', 'data', 'layout', 'size');
    sentEarly('a reason');
    drewPast('an API', ()=>{});
    assert.deepEqual([refusedInRust('a call'), refusedInRust('a call')], [true, false]);
    assert.deepEqual(made.map(([what])=>what),
        ['pass', 'pass', 'copy', 'submit', 'write', 'write', 'texture']);
    assert.deepEqual(made[4].slice(4), [0, 1 << 17]);
    assert.match(told(), new RegExp('^2 passes, 1 submits, 2 writeBuffer of 1\\.0 MB, 1 write'
        + 'Texture, 1 texel copies of 0\\.5 MB, 0 shader modules and 0 pipelines;'));
    assert.match(told(), /sent before a frame's end: a reason 1; draws with an index past their vertices: an API 1; right and refused in Rust: a call 2$/);
});

test('what a device compiles is counted, made at once or later', async()=>{
    /** @type {any[]} */
    const asked = [];
    const made = (/** @type {string} */ kind)=>(/** @type {any} */ descriptor)=>{
        asked.push([kind, descriptor]);
        return kind;
    };
    const device = { createShaderModule: made('module'), createRenderPipeline: made('now'),
        createRenderPipelineAsync: made('later') };
    const told = countWork(device);
    assert.equal(device.createShaderModule(1), 'module');
    assert.equal(device.createRenderPipeline(2), 'now');
    assert.equal(device.createRenderPipelineAsync(3), 'later');
    assert.deepEqual(asked, [['module', 1], ['now', 2], ['later', 3]]);
    assert.match(told(), /, 1 shader modules and 2 pipelines;/);
});
