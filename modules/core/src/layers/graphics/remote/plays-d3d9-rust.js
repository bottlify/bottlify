/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the graphics worker plays Direct3D roots with where `graphics.rust` asks for it
 * (`apis.js`).
 */

import { utf8 } from '../../../system/text.js';
import { playedDirect3D7 } from './d3d7.js';
import { sevenServices } from '../d3d9-core/live/seven.mjs';
import { eightRoot } from '../d3d9-core/legacy.mjs';
import { playedDirect3D } from './direct3d.js';
import { createProbeSync, spentLine } from '../d3d9-core/adapter.mjs';
import { playRust } from '../d3d9-core/live/root.mjs';
import { COMMANDS, commandSlot } from '../d3d9/commands.js';
import { D3D7_COMMANDS } from '../d3d7/commands.js';
import { D3D8_COMMANDS } from '../d3d8/commands.js';
import { SECTION, ofTable, stampOf } from '../internal/command-table.js';
import { compiledAt } from './rust-module.js';

/** A build names it with its digest. */
const FILE = /** @type {{ BOTTLIFY_D3D9_RUST?: string }} */ (import.meta).BOTTLIFY_D3D9_RUST
    ?? '../d3d9-core/d3d9.wasm';
const core = ofTable(await compiledAt(new URL(FILE, import.meta.url)),
    stampOf({ COMMANDS, commandSlot }));

// Fail while the worker can still decline a root. Instantiating a second
// device to check its tables would duplicate the Wasm arena.
const stamps = WebAssembly.Module.customSections(core, SECTION);
if (utf8.decode(new Uint8Array(stamps[1])) !== stampOf(D3D7_COMMANDS)
    || utf8.decode(new Uint8Array(stamps[2])) !== stampOf(D3D8_COMMANDS))
{
    throw new Error('Legacy renderer command table mismatch');
}

/** @param {any} gpu @param {number} width @param {number} height @param {any} settings */
const create = (gpu, width, height, settings)=>
    createProbeSync(gpu, core, width, height, { ...settings, translator: FILE });

export { spentLine };

/** The played device of a root, by its API. @type {Record<string, (services: any) => any>} */
export const PLAY = {
    d3d7: services=>{
        const own = sevenServices(services, create), played = playedDirect3D7(own);
        played.root.close = own.close;
        return played;
    },
    // cold: one factory per played root.
    d3d8: services=>playedDirect3D(options=>eightRoot(options, create), services),
    // cold: once a root
    d3d9: services=>playRust(services, create, (/** @type {any} */ status)=>{
        // What it refuses of a draw it says itself.
        if (status.error)
        {
            services.divergence?.('Direct3D', status.error, 'loss');
        }
    }),
};
