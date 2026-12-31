/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The canvas that is a texture (`canvas-texture.mjs`), as a worker's code meets it. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { CANVAS_ON_TEXTURE } from './canvas-texture.mjs';

/** A worker's globals once the script ran in them, and the textures its device was asked for. */
function worker(){
    /** @type {any[]} */
    const made = [];
    const device = { createTexture: (/** @type {any} */ asked)=>{
        const texture = { width: asked.size[0], height: asked.size[1], format: asked.format,
            destroyed: false, destroy(){
                this.destroyed = true;
            } };
        made.push(texture);
        return texture;
    } };
    class OffscreenCanvas {
        /** @param {number} [width] @param {number} [height] */
        constructor(width = 640, height = 480){
            this.width = width;
            this.height = height;
        }

        /** @param {string} kind */
        getContext(kind){
            return `the browser's own ${kind}`;
        }

        transferToImageBitmap(){
            return `a picture ${this.width} wide`;
        }
    }
    const globals = { OffscreenCanvas, WeakMap };
    runInNewContext(CANVAS_ON_TEXTURE, globals);
    return { canvas: /** @type {any} */ (new globals.OffscreenCanvas()), device, made };
}

test('a WebGPU context hands out one texture of the canvas\'s size until that changes', ()=>{
    const { canvas, device, made } = worker();
    const context = canvas.getContext('webgpu');
    assert.equal(canvas.getContext('webgpu'), context, 'a canvas has one context');
    context.configure({ device, format: 'bgra8unorm' });
    assert.equal(context.getCurrentTexture(), context.getCurrentTexture());
    canvas.width = 800;
    const wider = context.getCurrentTexture();
    assert.deepEqual([made.length, made[0].destroyed, wider.width, wider.height, wider.format],
        [2, true, 800, 480, 'bgra8unorm']);
});

test('any other context is the browser\'s, and a thread with no canvas is left alone', ()=>{
    assert.equal(worker().canvas.getContext('2d'), 'the browser\'s own 2d');
    assert.doesNotThrow(()=>runInNewContext(CANVAS_ON_TEXTURE, {}));
});

test('a picture of such a canvas is of one pixel, another\'s is its own', ()=>{
    const { canvas } = worker();
    assert.equal(canvas.transferToImageBitmap(), 'a picture 640 wide');
    canvas.getContext('webgpu');
    assert.equal(canvas.transferToImageBitmap(), 'a picture 1 wide');
});
