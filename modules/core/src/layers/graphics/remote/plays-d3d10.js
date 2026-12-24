/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** What the graphics worker plays Direct3D 10 and 11 roots with (`apis.js`). */

import { createDirect3D10 } from '../d3d10/root.js';
import { playedDirect3D10 } from './d3d10.js';

/** The played device of a root, by its API. @type {Record<string, (services: any) => any>} */
export const PLAY = { d3d10: services=>playedDirect3D10(createDirect3D10, services) };
