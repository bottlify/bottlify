/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// file-guest.js's @guestCode functions as the engine reaches them, each width's code
// loaded when a process of that width is made. Written by `npm run build`
// (scripts/build-guest-code.mjs), not edited by hand: a unit test compares.

import { declareGuestCode } from '../../../system/guest-code.js';

const FUNCTIONS = /** @type {const} */ ({
    ReadFile: {
        convention: 'stdcall',
        sig: 'BOOL ReadFile(HANDLE, LPVOID, DWORD count, LPDWORD lpNumberOfBytesRead, '
            + 'LPOVERLAPPED)',
        params: ['u32', 'ptr', 'u32', 'ptr', 'ptr'],
        returns: 'u32',
        uses: [
            'u8', 'u32', 'setU8', 'setU32', 'copyUp', 'compareExchange', 'exchangePair', 'teb',
            'host', 'pointerBytes',
        ],
        wide: true,
    },
    SetFilePointer: {
        convention: 'stdcall',
        sig: 'DWORD SetFilePointer(HANDLE, LONG lDistanceToMove, PLONG lpDistanceToMoveHigh, '
            + 'DWORD method)',
        params: ['u32', 'i32', 'ptr', 'u32'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'compareExchange', 'exchangePair', 'teb', 'host', 'pointerBytes'],
        wide: true,
    },
    SetFilePointerEx: {
        convention: 'stdcall',
        sig: 'BOOL SetFilePointerEx(HANDLE, LARGE_INTEGER liDistanceToMove, '
            + 'PLARGE_INTEGER lpNewFilePointer, DWORD dwMoveMethod)',
        params: ['u32', 'i64', 'ptr', 'u32'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'compareExchange', 'exchangePair', 'low64', 'high64', 'host'],
        wide: true,
    },
    GetFileSize: {
        convention: 'stdcall',
        sig: 'DWORD GetFileSize(HANDLE, LPDWORD lpFileSizeHigh)',
        params: ['u32', 'ptr'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'compareExchange', 'teb', 'host', 'pointerBytes'],
        wide: true,
    },
    GetFileSizeEx: {
        convention: 'stdcall',
        sig: 'BOOL GetFileSizeEx(HANDLE, PLARGE_INTEGER lpFileSize)',
        params: ['u32', 'ptr'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'compareExchange', 'host'],
        wide: true,
    },
    GetFileType: {
        convention: 'stdcall',
        sig: 'DWORD GetFileType(HANDLE hFile)',
        params: ['u32'],
        returns: 'u32',
        uses: ['u32', 'compareExchange', 'host'],
        wide: true,
    },
});

export const COMPILED = declareGuestCode('layers/win32/kernel32/file-guest.js', FUNCTIONS, {
    32: ()=>import('./file-guest.x86.js'),
    64: ()=>import('./file-guest.x64.js'),
});
