/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// inguest-threads.js's @guestCode functions as the engine reaches them, each width's code
// loaded when a process of that width is made. Written by `npm run build`
// (scripts/build-guest-code.mjs), not edited by hand: a unit test compares.

import { declareGuestCode } from '../../../system/guest-code.js';

const FUNCTIONS = /** @type {const} */ ({
    _Mtx_lock: {
        convention: 'cdecl',
        sig: 'int _Mtx_lock(_Mtx_t *mutex)',
        params: ['ptr'],
        returns: 'i32',
        uses: ['u32', 'setU32', 'ptr', 'teb', 'callStd', 'pointerBytes'],
        wide: true,
    },
    _Mtx_trylock: {
        convention: 'cdecl',
        sig: 'int _Mtx_trylock(_Mtx_t *mutex)',
        params: ['ptr'],
        returns: 'i32',
        uses: ['u32', 'setU32', 'ptr', 'teb', 'callStd', 'pointerBytes'],
        wide: true,
    },
    _Mtx_unlock: {
        convention: 'cdecl',
        sig: 'int _Mtx_unlock(_Mtx_t *mutex)',
        params: ['ptr'],
        returns: 'i32',
        uses: ['u32', 'setU32', 'ptr', 'callStd', 'pointerBytes'],
        wide: true,
    },
    _Mtx_current_owns: {
        convention: 'cdecl',
        sig: 'int _Mtx_current_owns(_Mtx_t *mutex)',
        params: ['ptr'],
        returns: 'i32',
        uses: ['u32', 'ptr', 'teb', 'pointerBytes'],
        wide: true,
    },
    _Cnd_wait: {
        convention: 'cdecl',
        sig: 'int _Cnd_wait(_Cnd_t *condition, _Mtx_t *mutex)',
        params: ['ptr', 'ptr'],
        returns: 'i32',
        uses: ['u32', 'setU32', 'ptr', 'teb', 'callStd', 'pointerBytes'],
        wide: true,
    },
    _Cnd_timedwait: {
        convention: 'cdecl',
        sig: 'int _Cnd_timedwait(_Cnd_t *condition, _Mtx_t *mutex, const xtime *until)',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'i32',
        uses: ['u32', 'setU32', 'ptr', 'teb', 'call', 'callStd', 'pointerBytes'],
        wide: true,
    },
    _Cnd_signal: {
        convention: 'cdecl',
        sig: 'int _Cnd_signal(_Cnd_t *condition)',
        params: ['ptr'],
        returns: 'i32',
        uses: ['ptr', 'callStd'],
        wide: true,
    },
    _Cnd_broadcast: {
        convention: 'cdecl',
        sig: 'int _Cnd_broadcast(_Cnd_t *condition)',
        params: ['ptr'],
        returns: 'i32',
        uses: ['ptr', 'callStd'],
        wide: true,
    },
    _Call_onceEx: {
        convention: 'cdecl',
        sig: 'void _Call_onceEx(int *once, void (*routine)(void *), void *argument)',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'void',
        uses: ['u32', 'setU32', 'call', 'callStd'],
        wide: true,
    },
    onceUnwound: {
        convention: 'cdecl',
        params: ['ptr', 'ptr'],
        returns: 'i32',
        uses: ['u32', 'setU32', 'ptr', 'callStd', 'pointerBytes'],
        wide: true,
    },
    enterSection: {
        convention: 'cdecl',
        params: ['ptr'],
        returns: 'void',
        uses: ['callStd'],
        wide: true,
    },
    leaveSection: {
        convention: 'cdecl',
        params: ['ptr'],
        returns: 'void',
        uses: ['callStd'],
        wide: true,
    },
    joinThread: {
        convention: 'cdecl',
        params: ['u32', 'u32', 'ptr'],
        returns: 'i32',
        uses: ['callStd'],
        wide: true,
    },
    joinThreadAt: {
        convention: 'cdecl',
        params: ['ptr', 'ptr'],
        returns: 'i32',
        uses: ['u32', 'callStd'],
        wide: true,
    },
    threadStart: {
        convention: 'stdcall',
        params: ['ptr'],
        returns: 'u32',
        uses: ['ptr', 'call', 'pointerBytes'],
        wide: true,
    },
    launchPad: {
        convention: 'thiscall',
        params: ['ptr', 'ptr'],
        returns: 'void',
        uses: ['u8', 'u32', 'setU32', 'ptr', 'teb', 'call', 'callStd', 'pointerBytes'],
        wide: true,
    },
    releasePad: {
        convention: 'thiscall',
        params: ['ptr'],
        returns: 'void',
        uses: ['setU8', 'ptr', 'callStd', 'pointerBytes'],
        wide: true,
    },
});

export const COMPILED = declareGuestCode('layers/win32/msvcrt/inguest-threads.js', FUNCTIONS, {
    32: ()=>import('./inguest-threads.x86.js'),
    64: ()=>import('./inguest-threads.x64.js'),
});
