/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { playRust } from './root.mjs';
import { createProbeSync } from '../adapter.mjs';

const url = new URL('../d3d9.wasm', import.meta.url);
const compiled = await WebAssembly.compileStreaming(fetch(url));
/** @param {any} gpu @param {number} w @param {number} h @param {any} settings */
const create = (gpu, w, h, settings)=>createProbeSync(gpu, compiled, w, h, settings);
/** @param {any} status */
const notify = status=>fetch('/rust-d3d9-status', { method: 'POST',
    body: JSON.stringify(status) }).catch(()=>{});
const watched = new WeakMap();
/** @param {any} services */
export function play(services){
    const gpu = services.gpuDevice;
    let state = watched.get(gpu);
    if (!state)
    {
        const seen = new Set();
        state = { gpuErrors: 0 };
        watched.set(gpu, state);
        gpu.addEventListener('uncapturederror', (/** @type {any} */ e)=>{
            state.gpuErrors++;
            if (seen.size < 20)
            {
                const message = e.error.message.slice(0, 1000);
                if (!seen.has(message))
                {
                    seen.add(message);
                    notify({ gpuError: message, ...state });
                }
            }
        });
        gpu.lost.then((/** @type {any} */ info)=>notify({ deviceLost: info.reason, detail: info.message }));
    }
    return playRust(services, create, (/** @type {any} */ status)=>notify({ ...status, ...state }));
}
