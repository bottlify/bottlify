/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** OpenGL's core in Rust, compiled once a thread: for what draws with it (`plays-opengl-rust.js`)
 * and for what answers the program with it (`parts/opengl-model.js`). */

import { ofTable, stampOf } from '../internal/command-table.js';
import { GL_COMMANDS } from '../opengl/commands.js';
import { compiledAt } from './rust-module.js';

/** A build names it with its digest. */
export const FILE = /** @type {{ BOTTLIFY_OPENGL_RUST?: string }} */ (import.meta).BOTTLIFY_OPENGL_RUST
    ?? '../opengl-core/live/renderer.wasm';
export const openglRust = ofTable(await compiledAt(new URL(FILE, import.meta.url)).catch(e=>{
    throw new Error('OpenGL cannot be drawn, its core did not load', { cause: e });
}), stampOf(GL_COMMANDS));
