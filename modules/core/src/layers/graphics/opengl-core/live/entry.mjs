/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { rustPlayer } from './bridge.mjs';
import { createDevice } from './device.mjs';

export { compressedDigest, compressedDigests, imageDigests, pixelDigests }
    from '../../opengl/texel-digests.js';

const url = new URL('./renderer.wasm', import.meta.url);
const renderer = await WebAssembly.compileStreaming(fetch(url));
export const PLAY = { opengl: (/** @type {any} */ services)=>rustPlayer(services, renderer, createDevice) };
