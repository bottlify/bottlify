/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The shaders in Rust of the module in the tree, for a device drawn in a test. */

import { readFileSync } from 'node:fs';
import { createShaders } from './shaders.mjs';

const module = new WebAssembly.Module(readFileSync(new URL('./d3d10.wasm', import.meta.url)));
/** Of an instance of their own. */
export const freshShaders = ()=>createShaders(module);
export const rustShaders = freshShaders();
