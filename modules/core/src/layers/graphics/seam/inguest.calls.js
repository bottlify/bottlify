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
    TestCooperativeLevel: {
        convention: 'stdcall',
        params: ['ptr'],
        returns: 'u32',
        uses: ['u32', 'host', 'pointerBytes'],
        wide: true,
    },
    GetCreationParameters: {
        convention: 'stdcall',
        params: ['ptr', 'ptr'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'host', 'pointerBytes'],
        wide: true,
    },
    GetDisplayMode: {
        convention: 'stdcall',
        params: ['ptr', 'u32', 'ptr'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'host', 'pointerBytes'],
        wide: true,
    },
    GetDisplayMode8: {
        convention: 'stdcall',
        params: ['ptr', 'ptr'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'host', 'pointerBytes'],
        wide: true,
    },
    GetSoftwareVertexProcessing: {
        convention: 'stdcall',
        params: ['ptr'],
        returns: 'u32',
        uses: ['u32', 'host', 'pointerBytes'],
        wide: true,
    },
    GetLevelCount: {
        convention: 'stdcall',
        params: ['ptr'],
        returns: 'u32',
        uses: ['u32', 'host', 'pointerBytes'],
        wide: true,
    },
    BufferGetDesc: {
        convention: 'stdcall',
        params: ['ptr', 'ptr'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'host', 'pointerBytes'],
        wide: true,
    },
    QueryGetType: {
        convention: 'stdcall',
        params: ['ptr'],
        returns: 'u32',
        uses: ['u32', 'host', 'pointerBytes'],
        wide: true,
    },
    QueryGetDataSize: {
        convention: 'stdcall',
        params: ['ptr'],
        returns: 'u32',
        uses: ['u32', 'host', 'pointerBytes'],
        wide: true,
    },
    QueryIssue: {
        convention: 'stdcall',
        params: ['ptr', 'u32'],
        returns: 'u32',
        uses: ['u32', 'host', 'pointerBytes'],
        wide: true,
    },
    QueryGetData: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'u32', 'u32'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'host', 'pointerBytes'],
        wide: true,
    },
});

export const COMPILED = declareGuestCode('layers/graphics/seam/inguest.js', FUNCTIONS, {
    32: ()=>import('./inguest.x86.js'),
    64: ()=>import('./inguest.x64.js'),
});
