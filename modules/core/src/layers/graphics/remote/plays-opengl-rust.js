/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** What the graphics worker plays OpenGL roots with unless a run says otherwise (`apis.js`). */

import { rustPlayer } from '../opengl-core/live/bridge.mjs';
import { createDevice } from '../opengl-core/live/device.mjs';
import { FILE, openglRust } from './opengl-rust.js';

export { compressedDigest, compressedDigests, imageDigests, pixelDigests }
    from '../opengl/texel-digests.js';

/** The played device of a root, by its API. @type {Record<string, (services: any) => any>} */
// cold: once a device.
export const PLAY = { opengl: services=>rustPlayer({ ...services, translator: FILE }, openglRust,
    createDevice) };
