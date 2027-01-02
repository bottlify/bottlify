/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// constants-setters.js's @guestCode functions as the engine reaches them, each width's code
// loaded when a process of that width is made. Written by `npm run build`
// (scripts/build-guest-code.mjs), not edited by hand: a unit test compares.

import { declareGuestCode } from '../../../system/guest-code.js';

const FUNCTIONS = /** @type {const} */ ({
    LayRegisters: {
        convention: 'cdecl',
        params: ['ptr', 'ptr', 'u32', 'u32', 'u32', 'u32'],
        returns: 'void',
        uses: ['u32', 'setU32'],
        wide: true,
    },
    SetMatrix: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr', 'ptr'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'callStd', 'host', 'pointerBytes'],
        wide: true,
    },
    SetMatrixTranspose: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr', 'ptr'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'callStd', 'host', 'pointerBytes'],
        wide: true,
    },
    SetVector: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr', 'ptr'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'callStd', 'host', 'pointerBytes'],
        wide: true,
    },
    SetFloat: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr', 'f32bits'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'callStd', 'host', 'pointerBytes'],
        wide: true,
    },
    SetDefaults: {
        convention: 'stdcall',
        params: ['ptr', 'ptr'],
        returns: 'u32',
        uses: ['u32', 'callStd', 'host', 'pointerBytes'],
        wide: true,
    },
    GetConstantDesc: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr', 'ptr'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'host', 'pointerBytes'],
        wide: true,
    },
    GetConstant: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'u32'],
        returns: 'u32',
        uses: ['u32', 'host', 'pointerBytes'],
        wide: true,
    },
    GetConstantElement: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'u32'],
        returns: 'u32',
        uses: ['u32', 'host', 'pointerBytes'],
        wide: true,
    },
});

export const COMPILED = declareGuestCode('layers/win32/d3dx9/constants-setters.js', FUNCTIONS, {
    32: ()=>import('./constants-setters.x86.js'),
    64: ()=>import('./constants-setters.x64.js'),
});
