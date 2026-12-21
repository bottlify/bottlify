/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// inguest-quaternion.js's @guestCode functions as the engine reaches them, each width's code
// loaded when a process of that width is made. Written by `npm run build`
// (scripts/build-guest-code.mjs), not edited by hand: a unit test compares.

import { declareGuestCode } from '../../../system/guest-code.js';

const FUNCTIONS = /** @type {const} */ ({
    D3DXQuaternionMultiply: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXQuaternionNormalize: {
        convention: 'stdcall',
        params: ['ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXQuaternionInverse: {
        convention: 'stdcall',
        params: ['ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXQuaternionLn: {
        convention: 'stdcall',
        params: ['ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setU32', 'setF32'],
        wide: true,
    },
    D3DXQuaternionExp: {
        convention: 'stdcall',
        params: ['ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXQuaternionRotationAxis: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'f32'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXQuaternionRotationYawPitchRoll: {
        convention: 'stdcall',
        params: ['ptr', 'f32', 'f32', 'f32'],
        returns: 'ptr',
        uses: ['setF32'],
        wide: true,
    },
    D3DXQuaternionRotationMatrix: {
        convention: 'stdcall',
        params: ['ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXQuaternionToAxisAngle: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'void',
        uses: ['f32', 'u32', 'setU32', 'setF32'],
        wide: true,
    },
    D3DXQuaternionSlerp: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr', 'f32'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXQuaternionSquad: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr', 'ptr', 'ptr', 'f32'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXQuaternionBaryCentric: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr', 'ptr', 'f32', 'f32'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXQuaternionSquadSetup: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr', 'ptr', 'ptr', 'ptr', 'ptr'],
        returns: 'void',
        uses: ['f32', 'setF32'],
        wide: true,
    },
});

export const COMPILED = declareGuestCode('layers/win32/d3dx9/inguest-quaternion.js', FUNCTIONS, {
    32: ()=>import('./inguest-quaternion.x86.js'),
    64: ()=>import('./inguest-quaternion.x64.js'),
});
