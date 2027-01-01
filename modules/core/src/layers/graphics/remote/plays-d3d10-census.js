/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the graphics worker plays Direct3D 10 and 11 roots with where `graphics.rust` is
 * `'direct3d10-census'`: the JavaScript, and beside it the core counting what it has not
 * (`d3d10-core/census.mjs`). A measurement, and no way to play.
 */

import { createDirect3D10 } from '../d3d10/root.js';
import { createCensus } from '../d3d10-core/census.mjs';
import { playedDirect3D10 } from './d3d10.js';
import { compiledAt } from './rust-module.js';

/** A build names it with its digest. */
const FILE = /** @type {{ BOTTLIFY_D3D10_DRAWING?: string }} */ (import.meta).BOTTLIFY_D3D10_DRAWING
    ?? '../d3d10-core/drawing.wasm';
const core = await compiledAt(new URL(FILE, import.meta.url));

/** @type {typeof createDirect3D10} */
const create = options=>createDirect3D10({ ...options,
    live: (made, eleven, own)=>createCensus(core, made, eleven, own) });

/** What a report names it by. */
export const DRAWS = 'JavaScript, what the core in Rust has not counted beside it';
/** The played device of a root, by its API. @type {Record<string, (services: any) => any>} */
export const PLAY = { d3d10: services=>playedDirect3D10(create, services) };
