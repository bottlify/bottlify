/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The shaders in Rust of the module in the tree, and the core whole, for a device in a test. */

import { readFileSync } from 'node:fs';
import { createCensus } from './census.mjs';
import { createLive } from './live.mjs';
import { createShaders } from './shaders.mjs';

const module = new WebAssembly.Module(readFileSync(new URL('./d3d10.wasm', import.meta.url)));
/** Of an instance of their own. */
export const freshShaders = ()=>createShaders(module);
export const rustShaders = freshShaders();

const drawing = new WebAssembly.Module(readFileSync(new URL('./drawing.wasm', import.meta.url)));
/** A device drawn in JavaScript, with what the core has not counted beside it.
 * @type {(options: any, eleven: boolean, own?: any) => any} */
export const rustCensus = (options, eleven, own)=>createCensus(drawing, options, eleven, own);
/** A device drawn by the core. @type {(options: any, eleven: boolean) => any} */
export const rustLive = (options, eleven)=>createLive(drawing, options, eleven);
