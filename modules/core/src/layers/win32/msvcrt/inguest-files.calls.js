/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// inguest-files.js's @guestCode functions as the engine reaches them, each width's code
// loaded when a process of that width is made. Written by `npm run build`
// (scripts/build-guest-code.mjs), not edited by hand: a unit test compares.

import { declareGuestCode } from '../../../system/guest-code.js';

const FUNCTIONS = /** @type {const} */ ({
    copyFile: {
        convention: 'cdecl',
        params: ['ptr', 'ptr', 'u32'],
        returns: 'u32',
        uses: ['callStd'],
        wide: true,
    },
    moveFile: {
        convention: 'cdecl',
        params: ['ptr', 'ptr'],
        returns: 'u32',
        uses: ['callStd'],
        wide: true,
    },
    linkFile: {
        convention: 'cdecl',
        params: ['ptr', 'ptr'],
        returns: 'u32',
        uses: ['callStd'],
        wide: true,
    },
    removeFile: {
        convention: 'cdecl',
        params: ['ptr'],
        returns: 'u32',
        uses: ['callStd'],
        wide: true,
    },
    makeDirectory: {
        convention: 'cdecl',
        params: ['ptr'],
        returns: 'i32',
        uses: ['callStd'],
        wide: true,
    },
    removeDirectory: {
        convention: 'cdecl',
        params: ['ptr'],
        returns: 'i32',
        uses: ['callStd'],
        wide: true,
    },
});

export const COMPILED = declareGuestCode('layers/win32/msvcrt/inguest-files.js', FUNCTIONS, {
    32: ()=>import('./inguest-files.x86.js'),
    64: ()=>import('./inguest-files.x64.js'),
});
