/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the graphics worker plays Direct3D 9 roots with where `graphics.rust` asks for it
 * (`apis.js`).
 */

import { createProbeSync } from '../d3d9-core/adapter.mjs';
import { playRust } from '../d3d9-core/live/root.mjs';
import { COMMANDS, commandSlot } from '../d3d9/commands.js';
import { ofTable, stampOf } from '../internal/command-table.js';
import { compiledAt } from './rust-module.js';

/** A build names it with its digest. */
const FILE = /** @type {{ BOTTLIFY_D3D9_RUST?: string }} */ (import.meta).BOTTLIFY_D3D9_RUST
    ?? '../d3d9-core/d3d9.wasm';
const core = ofTable(await compiledAt(new URL(FILE, import.meta.url)),
    stampOf({ COMMANDS, commandSlot }));

/** @param {any} gpu @param {number} width @param {number} height @param {any} settings */
const create = (gpu, width, height, settings)=>createProbeSync(gpu, core, width, height, settings);

/** The played device of a root, by its API. @type {Record<string, (services: any) => any>} */
export const PLAY = {
    // cold: once a root
    d3d9: services=>playRust(services, create, (/** @type {any} */ status)=>{
        // What it refuses of a draw it says itself.
        if (status.error)
        {
            services.divergence?.('Direct3D', status.error, 'loss');
        }
    }),
};
