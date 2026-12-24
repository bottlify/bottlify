/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the graphics worker plays Direct3D 7, 8 and 9 roots with (`apis.js`): one
 * renderer, so one part.
 */

import { createDirect3D8 } from '../d3d8/device.js';
import { createDirect3D9 } from '../d3d9/device.js';
import { playedDirect3D7 } from './d3d7.js';
import { playedDirect3D } from './direct3d.js';

export { dumpDigits, srgbHonoured } from '../d3d8/render.js';

/** The played device of a root, by its API. @type {Record<string, (services: any) => any>} */
export const PLAY = {
    d3d7: playedDirect3D7,
    d3d8: services=>playedDirect3D(createDirect3D8, services),
    d3d9: services=>playedDirect3D(createDirect3D9, services),
};
