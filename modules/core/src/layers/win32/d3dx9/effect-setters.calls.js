/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// effect-setters.js's @guestCode functions as the engine reaches them, each width's code
// loaded when a process of that width is made. Written by `npm run build`
// (scripts/build-guest-code.mjs), not edited by hand: a unit test compares.

import { declareGuestCode } from '../../../system/guest-code.js';

const FUNCTIONS = /** @type {const} */ ({
    SetMatrix: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'ptr', 'callStd', 'host', 'pointerBytes'],
        wide: true,
    },
    SetMatrixTranspose: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'ptr', 'callStd', 'host', 'pointerBytes'],
        wide: true,
    },
    SetVector: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'ptr', 'callStd', 'host', 'pointerBytes'],
        wide: true,
    },
    SetVectorArray: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr', 'u32'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'ptr', 'callStd', 'host', 'pointerBytes'],
        wide: true,
    },
    SetFloat: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'f32bits'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'ptr', 'callStd', 'host', 'pointerBytes'],
        wide: true,
    },
    SetInt: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'u32'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'ptr', 'callStd', 'host', 'pointerBytes'],
        wide: true,
    },
    SetBool: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'u32'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'ptr', 'callStd', 'host', 'pointerBytes'],
        wide: true,
    },
    SetTexture: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'ptr', 'setPtr', 'callStd', 'host', 'pointerBytes'],
        wide: true,
    },
    SetValue: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr', 'u32'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'ptr', 'callStd', 'host', 'pointerBytes'],
        wide: true,
    },
    SetIntArray: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr', 'u32'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'ptr', 'callStd', 'host', 'pointerBytes'],
        wide: true,
    },
    SetFloatArray: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr', 'u32'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'ptr', 'callStd', 'host', 'pointerBytes'],
        wide: true,
    },
    SetBoolArray: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr', 'u32'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'ptr', 'callStd', 'host', 'pointerBytes'],
        wide: true,
    },
    SetMatrixArray: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr', 'u32'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'ptr', 'callStd', 'host', 'pointerBytes'],
        wide: true,
    },
    SetMatrixTransposeArray: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr', 'u32'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'ptr', 'callStd', 'host', 'pointerBytes'],
        wide: true,
    },
    SetMatrixPointerArray: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr', 'u32'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'ptr', 'callStd', 'host', 'pointerBytes'],
        wide: true,
    },
    SetMatrixTransposePointerArray: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr', 'u32'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'ptr', 'callStd', 'host', 'pointerBytes'],
        wide: true,
    },
    Resolve: {
        convention: 'stdcall',
        params: ['ptr', 'ptr'],
        returns: 'u32',
        uses: ['u8', 'u32', 'ptr', 'pointerBytes'],
        wide: true,
    },
    SetArrayRange: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'u32', 'u32'],
        returns: 'u32',
        uses: ['host'],
        wide: true,
    },
});

export const COMPILED = declareGuestCode('layers/win32/d3dx9/effect-setters.js', FUNCTIONS, {
    32: ()=>import('./effect-setters.x86.js'),
    64: ()=>import('./effect-setters.x64.js'),
});
