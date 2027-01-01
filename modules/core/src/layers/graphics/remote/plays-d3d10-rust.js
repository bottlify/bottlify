/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the graphics worker plays Direct3D 10 and 11 roots with where `graphics.rust` asks for it
 * (`apis.js`): the renderer in JavaScript, its shaders translated and linked in Rust.
 */

import { createDirect3D10 } from '../d3d10/root.js';
import { createShaders } from '../d3d10-core/shaders.mjs';
import { playedDirect3D10 } from './d3d10.js';
import { compiledAt } from './rust-module.js';

/** A build names it with its digest. */
const FILE = /** @type {{ BOTTLIFY_D3D10_RUST?: string }} */ (import.meta).BOTTLIFY_D3D10_RUST
    ?? '../d3d10-core/d3d10.wasm';
/** One for every root: it holds nothing between two requests. */
const shaders = createShaders(await compiledAt(new URL(FILE, import.meta.url)));

/** @type {typeof createDirect3D10} */
const create = options=>createDirect3D10({ ...options, shaders });

export const DRAWS = 'JavaScript, its shaders by Rust';

/** The played device of a root, by its API. @type {Record<string, (services: any) => any>} */
export const PLAY = { d3d10: services=>playedDirect3D10(create, services) };
