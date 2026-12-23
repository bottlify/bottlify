/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// effect-commit.js's @guestCode functions as the engine reaches them, each width's code
// loaded when a process of that width is made. Written by `npm run build`
// (scripts/build-guest-code.mjs), not edited by hand: a unit test compares.

import { declareGuestCode } from '../../../system/guest-code.js';

const FUNCTIONS = /** @type {const} */ ({
    CommitChanges: {
        convention: 'stdcall',
        params: ['ptr'],
        returns: 'u32',
        uses: [
            'u32', 'i32', 'f32', 'f64', 'setU32', 'setF32', 'setF64', 'controlWord',
            'setControlWord', 'ptr', 'callStd', 'host', 'pointerBytes',
        ],
        wide: true,
    },
    BeginPass: {
        convention: 'stdcall',
        params: ['ptr', 'u32'],
        returns: 'u32',
        uses: [
            'u32', 'i32', 'f32', 'f64', 'setU32', 'setF32', 'setF64', 'controlWord',
            'setControlWord', 'ptr', 'setPtr', 'callStd', 'host', 'pointerBytes',
        ],
        wide: true,
    },
    EndPass: {
        convention: 'stdcall',
        params: ['ptr'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'ptr', 'setPtr', 'host', 'pointerBytes'],
        wide: true,
    },
    Begin: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'u32'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'ptr', 'setPtr', 'callStd', 'host', 'pointerBytes'],
        wide: true,
    },
    End: {
        convention: 'stdcall',
        params: ['ptr'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'ptr', 'setPtr', 'callStd', 'host', 'pointerBytes'],
        wide: true,
    },
    SetTechnique: {
        convention: 'stdcall',
        params: ['ptr', 'ptr'],
        returns: 'u32',
        uses: ['u32', 'ptr', 'setPtr', 'host', 'pointerBytes'],
        wide: true,
    },
    GetTechnique: {
        convention: 'stdcall',
        params: ['ptr', 'u32'],
        returns: 'u32',
        uses: ['u32', 'ptr', 'host', 'pointerBytes'],
        wide: true,
    },
    Walk: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'u32'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'f32', 'setF32', 'ptr', 'callStd', 'pointerBytes'],
        wide: true,
    },
    Evaluate: {
        convention: 'cdecl',
        params: ['ptr', 'ptr'],
        returns: 'void',
        uses: [
            'u32', 'i32', 'f32', 'f64', 'setU32', 'setF32', 'setF64', 'controlWord',
            'setControlWord', 'ptr', 'pointerBytes',
        ],
        wide: true,
    },
});

export const COMPILED = declareGuestCode('layers/win32/d3dx9/effect-commit.js', FUNCTIONS, {
    32: ()=>import('./effect-commit.x86.js'),
    64: ()=>import('./effect-commit.x64.js'),
});
