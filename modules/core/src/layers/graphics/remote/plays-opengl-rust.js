/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** What the graphics worker plays OpenGL roots with where `graphics.rust` asks for it (`apis.js`). */

import { rustPlayer } from '../opengl-core/live/bridge.mjs';
import { createDevice } from '../opengl-core/live/device.mjs';
import { ofTable, stampOf } from '../internal/command-table.js';
import { GL_COMMANDS } from '../opengl/commands.js';
import { compiledAt } from './rust-module.js';

export { compressedDigest, compressedDigests, imageDigests, pixelDigests }
    from '../opengl/texel-digests.js';

/** A build names it with its digest. */
const FILE = /** @type {{ BOTTLIFY_OPENGL_RUST?: string }} */ (import.meta).BOTTLIFY_OPENGL_RUST
    ?? '../opengl-core/live/renderer.wasm';
const renderer = ofTable(await compiledAt(new URL(FILE, import.meta.url)), stampOf(GL_COMMANDS));

/** The played device of a root, by its API. @type {Record<string, (services: any) => any>} */
export const PLAY = { opengl: services=>rustPlayer(services, renderer, createDevice) };
