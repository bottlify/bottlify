/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the graphics worker plays Direct3D 10 and 11 roots with where `graphics.rust` is
 * `'direct3d10'` (`apis.js`): all of the drawing by the core in Rust, and the objects and the
 * rules of the API in JavaScript. What the core has not stops the program's drawing, by name.
 */

import { createDirect3D10 } from '../d3d10/root.js';
import { createLive } from '../d3d10-core/live.mjs';
import { playedDirect3D10 } from './d3d10.js';
import { compiledAt } from './rust-module.js';

/** A build names it with its digest. */
const FILE = /** @type {{ BOTTLIFY_D3D10_DRAWING?: string }} */ (import.meta).BOTTLIFY_D3D10_DRAWING
    ?? '../d3d10-core/drawing.wasm';
const core = await compiledAt(new URL(FILE, import.meta.url));

/** @type {typeof createDirect3D10} */
const create = options=>createDirect3D10({ ...options,
    live: (made, eleven)=>createLive(core, made, eleven) });

/** The played device of a root, by its API. @type {Record<string, (services: any) => any>} */
export const PLAY = { d3d10: services=>playedDirect3D10(create, services) };
