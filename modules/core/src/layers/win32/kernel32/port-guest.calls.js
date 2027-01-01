/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// port-guest.js's @guestCode functions as the engine reaches them, each width's code
// loaded when a process of that width is made. Written by `npm run build`
// (scripts/build-guest-code.mjs), not edited by hand: a unit test compares.

import { declareGuestCode } from '../../../system/guest-code.js';

const FUNCTIONS = /** @type {const} */ ({
    GetQueuedCompletionStatus: {
        convention: 'stdcall',
        sig: 'BOOL GetQueuedCompletionStatus(HANDLE, LPDWORD, PULONG_PTR, LPOVERLAPPED *, DWORD)',
        params: ['u32', 'ptr', 'ptr', 'ptr', 'u32'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'teb', 'host', 'pointerBytes'],
        wide: true,
    },
});

export const COMPILED = declareGuestCode('layers/win32/kernel32/port-guest.js', FUNCTIONS, {
    32: ()=>import('./port-guest.x86.js'),
    64: ()=>import('./port-guest.x64.js'),
});
