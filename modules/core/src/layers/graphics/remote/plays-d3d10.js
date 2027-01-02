/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the graphics worker plays Direct3D 10 and 11 roots with (`apis.js`): all of the drawing by
 * the core in Rust, and the objects and the rules of the API in JavaScript.
 */

import { createDirect3D10 } from '../parts/direct3d10-drawn.js';
import { playedDirect3D10 } from './d3d10.js';

export const DRAWS = 'Rust';
/** The played device of a root, by its API. @type {Record<string, (services: any) => any>} */
export const PLAY = { d3d10: services=>playedDirect3D10(createDirect3D10, services) };
