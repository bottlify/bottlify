/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// semaphore-guest.js's @guestCode functions as the engine reaches them, each width's code
// loaded when a process of that width is made. Written by `npm run build`
// (scripts/build-guest-code.mjs), not edited by hand: a unit test compares.

import { declareGuestCode } from '../../../system/guest-code.js';

const FUNCTIONS = /** @type {const} */ ({
    waitSemaphore: {
        convention: 'stdcall',
        params: ['u32', 'u32'],
        returns: 'u32',
        uses: ['u32', 'compareExchange', 'host'],
        wide: true,
    },
    ReleaseSemaphore: {
        convention: 'stdcall',
        sig: 'BOOL ReleaseSemaphore(HANDLE, LONG lReleaseCount, LPLONG lpPreviousCount)',
        params: ['u32', 'u32', 'ptr'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'compareExchange', 'host'],
        wide: true,
    },
});

export const COMPILED = declareGuestCode('layers/win32/kernel32/semaphore-guest.js', FUNCTIONS, {
    32: ()=>import('./semaphore-guest.x86.js'),
    64: ()=>import('./semaphore-guest.x64.js'),
});
