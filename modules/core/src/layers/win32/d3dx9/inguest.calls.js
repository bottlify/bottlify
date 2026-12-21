/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// inguest.js's @guestCode functions as the engine reaches them, each width's code
// loaded when a process of that width is made. Written by `npm run build`
// (scripts/build-guest-code.mjs), not edited by hand: a unit test compares.

import { declareGuestCode } from '../../../system/guest-code.js';

const FUNCTIONS = /** @type {const} */ ({
    D3DXMatrixMultiply: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXMatrixTranspose: {
        convention: 'stdcall',
        params: ['ptr', 'ptr'],
        returns: 'ptr',
        uses: ['u32', 'setU32'],
        wide: true,
    },
    D3DXMatrixInverse: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXMatrixTranslation: {
        convention: 'stdcall',
        params: ['ptr', 'u32', 'u32', 'u32'],
        returns: 'ptr',
        uses: ['setU32'],
        wide: true,
    },
    D3DXMatrixOrthoLH: {
        convention: 'stdcall',
        params: ['ptr', 'f32', 'f32', 'f32', 'f32'],
        returns: 'ptr',
        uses: ['setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixPerspectiveLH: {
        convention: 'stdcall',
        params: ['ptr', 'f32', 'f32', 'f32', 'f32'],
        returns: 'ptr',
        uses: ['setU32', 'setF32'],
        wide: true,
    },
    D3DXVec4Transform: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXVec3Transform: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXVec3TransformNormal: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXVec3TransformCoord: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXVec3TransformCoordArray: {
        convention: 'stdcall',
        params: ['ptr', 'u32', 'ptr', 'u32', 'ptr', 'u32'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXVec3Normalize: {
        convention: 'stdcall',
        params: ['ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXGetFVFVertexSize: {
        convention: 'stdcall',
        params: ['u32'],
        returns: 'u32',
        uses: [],
        wide: true,
    },
});

export const COMPILED = declareGuestCode('layers/win32/d3dx9/inguest.js', FUNCTIONS, {
    32: ()=>import('./inguest.x86.js'),
    64: ()=>import('./inguest.x64.js'),
});
