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
    GetCursorPos: {
        convention: 'stdcall',
        sig: 'BOOL GetCursorPos(LPPOINT lpPoint)',
        params: ['ptr'],
        returns: 'i32',
        uses: ['u32', 'setU32', 'ptr', 'teb', 'host', 'pointerBytes'],
        wide: true,
    },
    ShowCursor: {
        convention: 'stdcall',
        sig: 'int ShowCursor(BOOL bShow)',
        params: ['u32'],
        returns: 'i32',
        uses: ['i32', 'compareExchange', 'host'],
        wide: true,
    },
    GetForegroundWindow: {
        convention: 'stdcall',
        sig: 'HWND GetForegroundWindow(void)',
        params: [],
        returns: 'u32',
        uses: ['u32', 'host'],
        wide: true,
    },
    PeekMessage: {
        convention: 'stdcall',
        sig: 'BOOL PeekMessage(LPMSG, HWND, UINT, UINT, UINT)',
        params: ['ptr', 'u32', 'u32', 'u32', 'u32'],
        returns: 'i32',
        uses: ['u32', 'teb', 'tscMid', 'host', 'pointerBytes'],
        wide: true,
    },
});

export const COMPILED = declareGuestCode('layers/win32/user32/inguest.js', FUNCTIONS, {
    32: ()=>import('./inguest.x86.js'),
    64: ()=>import('./inguest.x64.js'),
});
