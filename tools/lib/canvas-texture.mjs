/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A canvas for a browser whose software GPU cannot show one.
 *
 * Chromium's SwiftShader loses the WebGPU device a few frames after a canvas is presented to, on
 * a machine with no GPU: OpenGL programs then draw into nothing to the end, and a Direct3D one
 * that waits for a query's answer waits for ever. What is measured there is a program that
 * stands still. Here the canvas's context hands out a plain texture of the canvas's size instead
 * of its swap chain's: the device lives, every call is made and done, and nothing is shown.
 *
 * `CANVAS_ON_TEXTURE` is the script, for each worker that may hold the canvas, put after the
 * worker's own code: it is there before the worker's first message.
 */

/** Runs in the browser, on its own: nothing of this file is in reach. */
function canvasOnTexture(){
    const canvases = /** @type {any} */ (globalThis).OffscreenCanvas?.prototype;
    if (!canvases)
    {
        return;
    }
    const { getContext } = canvases;
    /** @type {WeakMap<object, any>} */
    const contexts = new WeakMap();
    canvases.getContext = function(/** @type {string} */ kind, /** @type {any[]} */ ...rest){
        if (kind !== 'webgpu')
        {
            return getContext.call(this, kind, ...rest);
        }
        const canvas = this;
        /** @type {any} */
        let configured = null;
        /** @type {any} */
        let texture = null;
        const context = contexts.get(canvas) ?? {
            canvas,
            configure(/** @type {any} */ how){
                configured = how;
                texture?.destroy();
                texture = null;
            },
            unconfigure(){
                configured = null;
            },
            getConfiguration: ()=>configured,
            getCurrentTexture(){
                if (texture?.width !== canvas.width || texture?.height !== canvas.height)
                {
                    texture?.destroy();
                    // Copied from and to, bound and drawn into, whatever the asker names.
                    texture = configured.device.createTexture({ size: [canvas.width,
                        canvas.height], format: configured.format,
                    viewFormats: configured.viewFormats ?? [], usage: 1 | 2 | 4 | 16 });
                }
                return texture;
            },
        };
        contexts.set(canvas, context);
        return context;
    };
    const { transferToImageBitmap } = canvases;
    /** Where the page is sent each picture: one of a single pixel, as a canvas of no true context
     * has none to give, and a larger would be the tab's memory. @type {any} */
    let blank = null;
    canvases.transferToImageBitmap = function(){
        if (!contexts.has(this))
        {
            return transferToImageBitmap.call(this);
        }
        blank ??= new (/** @type {any} */ (globalThis).OffscreenCanvas)(1, 1);
        getContext.call(blank, '2d');
        return transferToImageBitmap.call(blank);
    };
}

export const CANVAS_ON_TEXTURE = `\n;(${canvasOnTexture})();\n`;
