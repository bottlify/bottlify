/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Direct3D 10's and 11's root as it draws, by the core in Rust (`../d3d10-core/live.mjs`): in the
 * graphics worker, or on the program's own thread where there is none (`../api-code.js`).
 */

import { createDirect3D10 as createRoot } from '../d3d10/root.js';
import { createLive } from '../d3d10-core/live.mjs';
import { compiledAt } from '../remote/rust-module.js';

/** A build names it with its digest. */
const FILE = /** @type {{ BOTTLIFY_D3D10_DRAWING?: string }} */ (import.meta).BOTTLIFY_D3D10_DRAWING
    ?? '../d3d10-core/drawing.wasm';
const core = await compiledAt(new URL(FILE, import.meta.url));

/** @param {import('../d3d10/device.js').DeviceOptions} [options] */
export function createDirect3D10(options){
    /** What draws for the devices there are. @type {Set<ReturnType<typeof createLive>>} */
    const drawing = new Set();
    const root = createRoot({ ...options,
        live(made, eleven){
            const live = createLive(core, made, eleven);
            const { dispose } = live.renderer;
            live.renderer.dispose = async()=>{
                await dispose();
                drawing.delete(live);
            };
            drawing.add(live);
            return live;
        } });
    return { ...root,
        /** The process is gone, and its devices with it, let go of or not: what each has on the GPU
         * goes once its frames have, or now where the GPU's device goes too.
         * @param {boolean} [now] */
        close(now = false){
            [...drawing].forEach(({ renderer })=>(now ? renderer.end() : renderer.dispose()));
            now && drawing.clear();
        } };
}
