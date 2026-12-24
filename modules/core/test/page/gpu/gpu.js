/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The page that runs a guest program against a real GPU: the engine and the device are a
 * worker's (`gpu.worker.js`), the page shows the frame and keeps the answer for its driver.
 *
 * Everything is reported rather than asserted: what the colours mean, and which of them is
 * right, belongs to whoever is driving.
 */

const out = /** @type {HTMLElement} */ (document.querySelector('#out'));
const canvas = /** @type {HTMLCanvasElement} */ (document.querySelector('#frame'));

/** @type {any} */
const namespace = { errors: [], result: null };
/** @type {any} */ (window).__bottlify__ = namespace;

/** @param {{ width: number, height: number, pixels: Uint8Array }} image */
function show(image){
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext('2d');
    context.putImageData(
        new ImageData(new Uint8ClampedArray(image.pixels), image.width, image.height), 0, 0);
}

const worker = new Worker(new URL('./gpu.worker.js', import.meta.url), { type: 'module' });

namespace.gpu = new Promise(resolve=>{
    worker.onmessage = event=>{
        const { gpu, image, result } = event.data;
        if (gpu)
        {
            out.textContent = gpu.available
                ? 'ready: a device answered, waiting for a program' : `no device: ${gpu.reason}`;
            resolve(gpu);
        }
        if (image)
        {
            show(image);
        }
        if (result)
        {
            out.textContent = JSON.stringify(result, null, 2);
            namespace.result = result;
        }
    };
    worker.onerror = event=>{
        const reason = `the engine's worker failed: ${event.message}`;
        namespace.errors.push(reason);
        namespace.result = { ok: false, error: reason };
        resolve({ available: false, reason });
    };
});

/** Starts a run and leaves its answer in `result`, polled for. @param {any} request */
namespace.start = request=>{
    namespace.result = null;
    worker.postMessage(request);
};
