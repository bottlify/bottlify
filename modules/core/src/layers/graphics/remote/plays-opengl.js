/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** What the graphics worker plays OpenGL roots with (`apis.js`). */

import { createGpuRenderer } from '../opengl/gpu.js';
import { createOpenglRoot } from '../opengl/root.js';
import { playedOpengl } from './opengl.js';

export { compressedDigest, compressedDigests, imageDigests, pixelDigests }
    from '../opengl/texel-digests.js';

/** The played device of a root, by its API. @type {Record<string, (services: any) => any>} */
export const PLAY = { opengl: services=>playedOpengl(createOpenglRoot,
    { ...services, createRenderer: createGpuRenderer }) };
