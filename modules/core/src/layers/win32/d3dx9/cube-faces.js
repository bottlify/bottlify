/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The direction a texel of each face of a cube map stands for, from its place across and down
 * the face, each of -1 to 1: +X, -X, +Y, -Y, +Z, -Z.
 *
 * @type {((u: number, v: number) => number[])[]}
 */
export const CUBE_FACES = [(u, v)=>[1, -v, -u], (u, v)=>[-1, -v, u], (u, v)=>[u, 1, v],
    (u, v)=>[u, -1, -v], (u, v)=>[u, -v, 1], (u, v)=>[-u, -v, -1]];
