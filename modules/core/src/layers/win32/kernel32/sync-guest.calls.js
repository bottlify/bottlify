/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// sync-guest.js's @guestCode functions as the engine reaches them, each width's code
// loaded when a process of that width is made. Written by `npm run build`
// (scripts/build-guest-code.mjs), not edited by hand: a unit test compares.

import { declareGuestCode } from '../../../system/guest-code.js';

const FUNCTIONS = /** @type {const} */ ({
    lookAgain: {
        convention: 'stdcall',
        params: ['u32', 'u32', 'u32'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'tscLow'],
        wide: true,
    },
    waitOne: {
        convention: 'stdcall',
        params: ['u32', 'u32', 'u32'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'compareExchange', 'teb', 'tscLow', 'pointerBytes'],
        wide: true,
    },
    WaitForSingleObject: {
        convention: 'stdcall',
        sig: 'DWORD WaitForSingleObject(HANDLE, DWORD dwMilliseconds)',
        params: ['u32', 'u32'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'compareExchange', 'teb', 'tscLow', 'host', 'pointerBytes'],
        wide: true,
    },
    WaitForSingleObjectEx: {
        convention: 'stdcall',
        sig: 'DWORD WaitForSingleObjectEx(HANDLE, DWORD dwMilliseconds, BOOL bAlertable)',
        params: ['u32', 'u32', 'u32'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'compareExchange', 'teb', 'tscLow', 'host', 'pointerBytes'],
        wide: true,
    },
    WaitForMultipleObjects: {
        convention: 'stdcall',
        sig: 'DWORD WaitForMultipleObjects(DWORD, const HANDLE *, BOOL bWaitAll, DWORD)',
        params: ['u32', 'ptr', 'u32', 'u32'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'compareExchange', 'teb', 'tscLow', 'host', 'pointerBytes'],
        wide: true,
    },
    WaitForMultipleObjectsEx: {
        convention: 'stdcall',
        sig: 'DWORD WaitForMultipleObjectsEx(DWORD, const HANDLE *, BOOL, DWORD, BOOL bAlertable)',
        params: ['u32', 'ptr', 'u32', 'u32', 'u32'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'compareExchange', 'teb', 'tscLow', 'host', 'pointerBytes'],
        wide: true,
    },
    ReleaseMutex: {
        convention: 'stdcall',
        sig: 'BOOL ReleaseMutex(HANDLE)',
        params: ['u32'],
        returns: 'u32',
        uses: ['u32', 'compareExchange', 'teb', 'host', 'pointerBytes'],
        wide: true,
    },
    SetEvent: {
        convention: 'stdcall',
        sig: 'BOOL SetEvent(HANDLE)',
        params: ['u32'],
        returns: 'u32',
        uses: ['u32', 'compareExchange', 'host'],
        wide: true,
    },
    ResetEvent: {
        convention: 'stdcall',
        sig: 'BOOL ResetEvent(HANDLE)',
        params: ['u32'],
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
    Sleep: {
        convention: 'stdcall',
        sig: 'VOID Sleep(DWORD dwMilliseconds)',
        params: ['u32'],
        returns: 'void',
        uses: ['u32', 'host'],
        wide: true,
    },
    SleepEx: {
        convention: 'stdcall',
        sig: 'DWORD SleepEx(DWORD dwMilliseconds, BOOL bAlertable)',
        params: ['u32', 'u32'],
        returns: 'u32',
        uses: ['u32', 'host'],
        wide: true,
    },
});

export const COMPILED = declareGuestCode('layers/win32/kernel32/sync-guest.js', FUNCTIONS, {
    32: ()=>import('./sync-guest.x86.js'),
    64: ()=>import('./sync-guest.x64.js'),
});
