/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { goesBy, installBitmaps } from './shown-bitmaps.js';
import { createFakeDevice } from './checked-device.fixture.js';
import { createRunScreen } from './run-screen.js';

const FORMAT = 'bgra8unorm';

/**
 * A run's screen on a canvas whose pictures go by a port, and the page that takes them when the
 * test lets it: a picture is the first byte of the canvas as it was handed over.
 *
 * @param {boolean} [keeps]  the screen keeps each process's picture (`windows`)
 */
function rig(keeps = false){
    const gpu = createFakeDevice();
    /** @type {number[]} */
    const sent = [];
    const canvas = /** @type {any} */ (gpu.canvas);
    canvas.transferToImageBitmap = ()=>({ width: canvas.width, height: canvas.height,
        first: gpu.screen.getCurrentTexture().bytes[0] });
    const port = { onmessage: /** @type {any} */ (null),
        postMessage: (/** @type {any} */ bitmap, /** @type {any[]} */ moved)=>{
            assert.equal(moved[0], bitmap, 'moved, not copied');
            sent.push(bitmap.first);
        } };
    goesBy(canvas, port);
    const screen = createRunScreen({ device: gpu.device, queue: gpu.queue, screen: gpu.screen,
        canvas, now: ()=>0, ...keeps ? { foreground: ()=>null, windows: ()=>[{ processId: 1,
            visible: true, rect: { left: 0, top: 0, right: 4, bottom: 4 } }] } : {} });
    /** @param {number} value */
    const frame = value=>{
        const texture = gpu.device.createTexture({ size: { width: 4, height: 4 }, format: FORMAT,
            usage: 0x17 });
        gpu.queue.writeTexture({ texture }, new Uint8Array(64).fill(value), { bytesPerRow: 16 },
            { width: 4, height: 4 });
        const made = { surface: { texture, width: 4, height: 4, format: FORMAT }, frameIndex: value,
            ...keeps ? { source: 1 } : {} };
        screen.take(made);
        screen.show(made);
    };
    return { screen, sent, frame, port, takes: ()=>port.onmessage({ data: 0 }) };
}

for (const keeps of [false, true])
{
    test(`a page that is busy holds one picture, and then has the newest${
        keeps ? ', of those kept by process' : ''}`, ()=>{
        const { screen, sent, frame, takes } = rig(keeps);
        frame(1);
        assert.deepEqual(sent, [1]);
        [2, 3, 4].forEach(frame);
        assert.deepEqual(sent, [1], 'not one more while the page has not taken it');
        takes();
        assert.deepEqual(sent, [1, 4], 'the last, those between never drawn');
        takes();
        assert.deepEqual(sent, [1, 4], 'nothing new, nothing sent');
        frame(5);
        assert.deepEqual(sent, [1, 4, 5]);
        assert.equal(screen.figures().held, 3);
    });
}

test('a screen that is over sends its last picture and leaves nothing of its run on the port', ()=>{
    const { screen, sent, frame, port } = rig(true);
    [1, 2, 3].forEach(frame);
    assert.equal(typeof port.onmessage, 'function');
    screen.dispose();
    assert.deepEqual(sent, [1, 3], 'though the page had not taken the first');
    assert.equal(port.onmessage, null);
});

test('the page shows each picture on its own canvas, at its size, and says it took it', async t=>{
    const global = /** @type {any} */ (globalThis);
    const before = global.OffscreenCanvas;
    t.after(()=>{
        global.OffscreenCanvas = before;
    });
    global.OffscreenCanvas = class {
        constructor(/** @type {number} */ width, /** @type {number} */ height){
            Object.assign(this, { width, height });
        }
    };
    /** @type {any[]} */
    const shown = [];
    const canvas = { width: 300, height: 150, getContext: (/** @type {string} */ kind)=>
        (kind === 'bitmaprenderer' ? { transferFromImageBitmap: (/** @type {any} */ bitmap)=>
            shown.push([bitmap.width, canvas.width, canvas.height]) } : null) };
    const given = installBitmaps(canvas);
    assert.ok(given);
    t.after(()=>given.port.close());
    assert.deepEqual([given.canvas.width, given.canvas.height], [300, 150]);
    const taken = new Promise(resolve=>{
        given.port.onmessage = resolve;
    });
    given.port.postMessage({ width: 640, height: 480 });
    await taken;
    assert.deepEqual(shown, [[640, 640, 480]]);
    assert.equal(installBitmaps({ width: 1, height: 1, getContext: ()=>null }), null,
        'a canvas that will not is given as it is');
});
