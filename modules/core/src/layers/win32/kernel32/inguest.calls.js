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
    MultiByteToWideChar: {
        convention: 'stdcall',
        sig: 'int MultiByteToWideChar(UINT CodePage, DWORD dwFlags, LPCCH lpMultiByteStr, '
            + 'int cbMultiByte, LPWSTR lpWideCharStr, int cchWideChar)',
        params: ['u32', 'u32', 'ptr', 'u32', 'ptr', 'u32'],
        returns: 'i32',
        uses: ['u8', 'setU16', 'host'],
        wide: true,
    },
    WideCharToMultiByte: {
        convention: 'stdcall',
        sig: 'int WideCharToMultiByte(UINT CodePage, DWORD dwFlags, LPCWCH lpWideCharStr, '
            + 'int cchWideChar, LPSTR lpMultiByteStr, int cbMultiByte, LPCCH lpDefaultChar, '
            + 'LPBOOL lpUsedDefaultChar)',
        params: ['u32', 'u32', 'ptr', 'u32', 'ptr', 'u32', 'ptr', 'ptr'],
        returns: 'i32',
        uses: ['u16', 'setU8', 'setU32', 'host'],
        wide: true,
    },
    FlushInstructionCache: {
        convention: 'stdcall',
        sig: 'BOOL FlushInstructionCache(HANDLE hProcess, LPCVOID lpBaseAddress, SIZE_T dwSize)',
        params: ['u32', 'ptr', 'u32'],
        returns: 'i32',
        uses: [],
        wide: true,
    },
    GetCurrentProcess: {
        convention: 'stdcall',
        sig: 'HANDLE GetCurrentProcess(VOID)',
        params: [],
        returns: 'i32',
        uses: [],
        wide: true,
    },
    GetCurrentThread: {
        convention: 'stdcall',
        sig: 'HANDLE GetCurrentThread(VOID)',
        params: [],
        returns: 'i32',
        uses: [],
        wide: true,
    },
});

export const COMPILED = declareGuestCode('layers/win32/kernel32/inguest.js', FUNCTIONS, {
    32: ()=>import('./inguest.x86.js'),
    64: ()=>import('./inguest.x64.js'),
});
