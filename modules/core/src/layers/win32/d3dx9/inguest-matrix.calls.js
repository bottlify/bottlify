/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// inguest-matrix.js's @guestCode functions as the engine reaches them, each width's code
// loaded when a process of that width is made. Written by `npm run build`
// (scripts/build-guest-code.mjs), not edited by hand: a unit test compares.

import { declareGuestCode } from '../../../system/guest-code.js';

const FUNCTIONS = /** @type {const} */ ({
    D3DXMatrixDeterminant: {
        convention: 'stdcall',
        params: ['ptr'],
        returns: 'f32',
        uses: ['f32'],
        wide: true,
    },
    D3DXMatrixMultiplyTranspose: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXMatrixScaling: {
        convention: 'stdcall',
        params: ['ptr', 'u32', 'u32', 'u32'],
        returns: 'ptr',
        uses: ['setU32'],
        wide: true,
    },
    D3DXMatrixRotationX: {
        convention: 'stdcall',
        params: ['ptr', 'f32'],
        returns: 'ptr',
        uses: ['setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixRotationY: {
        convention: 'stdcall',
        params: ['ptr', 'f32'],
        returns: 'ptr',
        uses: ['setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixRotationZ: {
        convention: 'stdcall',
        params: ['ptr', 'f32'],
        returns: 'ptr',
        uses: ['setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixRotationAxis: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'f32'],
        returns: 'ptr',
        uses: ['f32', 'setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixRotationYawPitchRoll: {
        convention: 'stdcall',
        params: ['ptr', 'f32', 'f32', 'f32'],
        returns: 'ptr',
        uses: ['setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixRotationQuaternion: {
        convention: 'stdcall',
        params: ['ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixLookAtLH: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixLookAtRH: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixPerspectiveFovLH: {
        convention: 'stdcall',
        params: ['ptr', 'f32', 'f32', 'f32', 'f32'],
        returns: 'ptr',
        uses: ['setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixPerspectiveFovRH: {
        convention: 'stdcall',
        params: ['ptr', 'f32', 'f32', 'f32', 'f32'],
        returns: 'ptr',
        uses: ['setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixPerspectiveRH: {
        convention: 'stdcall',
        params: ['ptr', 'f32', 'f32', 'f32', 'f32'],
        returns: 'ptr',
        uses: ['setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixPerspectiveOffCenterLH: {
        convention: 'stdcall',
        params: ['ptr', 'f32', 'f32', 'f32', 'f32', 'f32', 'f32'],
        returns: 'ptr',
        uses: ['setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixPerspectiveOffCenterRH: {
        convention: 'stdcall',
        params: ['ptr', 'f32', 'f32', 'f32', 'f32', 'f32', 'f32'],
        returns: 'ptr',
        uses: ['setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixOrthoRH: {
        convention: 'stdcall',
        params: ['ptr', 'f32', 'f32', 'f32', 'f32'],
        returns: 'ptr',
        uses: ['setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixOrthoOffCenterLH: {
        convention: 'stdcall',
        params: ['ptr', 'f32', 'f32', 'f32', 'f32', 'f32', 'f32'],
        returns: 'ptr',
        uses: ['setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixOrthoOffCenterRH: {
        convention: 'stdcall',
        params: ['ptr', 'f32', 'f32', 'f32', 'f32', 'f32', 'f32'],
        returns: 'ptr',
        uses: ['setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixReflect: {
        convention: 'stdcall',
        params: ['ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixShadow: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXMatrixAffineTransformation: {
        convention: 'stdcall',
        params: ['ptr', 'f32', 'ptr', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixTransformation: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr', 'ptr', 'ptr', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixAffineTransformation2D: {
        convention: 'stdcall',
        params: ['ptr', 'f32', 'ptr', 'f32', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixTransformation2D: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'f32', 'ptr', 'ptr', 'f32', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixDecompose: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'u32', 'setU32', 'setF32'],
        wide: true,
    },
});

export const COMPILED = declareGuestCode('layers/win32/d3dx9/inguest-matrix.js', FUNCTIONS, {
    32: ()=>import('./inguest-matrix.x86.js'),
    64: ()=>import('./inguest-matrix.x64.js'),
});
