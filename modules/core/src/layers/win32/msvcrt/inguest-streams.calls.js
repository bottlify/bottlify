/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// inguest-streams.js's @guestCode functions as the engine reaches them, each width's code
// loaded when a process of that width is made. Written by `npm run build`
// (scripts/build-guest-code.mjs), not edited by hand: a unit test compares.

import { declareGuestCode } from '../../../system/guest-code.js';

const FUNCTIONS = /** @type {const} */ ({
    rowAt: {
        convention: 'cdecl',
        params: ['ptr'],
        returns: 'u32',
        uses: ['u32', 'pointerBytes'],
        wide: true,
    },
    heldOf: {
        convention: 'cdecl',
        params: ['u32', 'u32'],
        returns: 'u32',
        uses: ['u32'],
        wide: true,
    },
    feof: {
        convention: 'cdecl',
        sig: 'int feof(FILE *stream)',
        params: ['ptr'],
        returns: 'i32',
        uses: ['u32', 'host', 'pointerBytes'],
        wide: true,
    },
    ferror: {
        convention: 'cdecl',
        sig: 'int ferror(FILE *stream)',
        params: ['ptr'],
        returns: 'i32',
        uses: ['u32', 'host', 'pointerBytes'],
        wide: true,
    },
    fgetc: {
        convention: 'cdecl',
        sig: 'int fgetc(FILE *stream)',
        params: ['ptr'],
        returns: 'i32',
        uses: ['u8', 'u32', 'ptr', 'compareExchange', 'exchangePair', 'host', 'pointerBytes'],
        wide: true,
    },
    _filbuf: {
        convention: 'cdecl',
        sig: 'int _filbuf(FILE *stream)',
        params: ['ptr'],
        returns: 'i32',
        uses: [
            'u8', 'u32', 'setU32', 'ptr', 'compareExchange', 'exchangePair', 'host', 'pointerBytes',
        ],
        wide: true,
    },
    ungetc: {
        convention: 'cdecl',
        sig: 'int ungetc(int c, FILE *stream)',
        params: ['i32', 'ptr'],
        returns: 'i32',
        uses: [
            'u8', 'u32', 'setU32', 'ptr', 'compareExchange', 'exchangePair', 'host', 'pointerBytes',
        ],
        wide: true,
    },
    bytesFor: {
        convention: 'cdecl',
        params: ['ptr', 'u32', 'u32', 'u32', 'u32', 'u32'],
        returns: 'u32',
        uses: ['u8'],
        wide: true,
    },
    foldInto: {
        convention: 'cdecl',
        params: ['ptr', 'ptr', 'u32'],
        returns: 'u32',
        uses: ['u8', 'setU8'],
        wide: true,
    },
    touch: {
        convention: 'cdecl',
        params: ['ptr', 'u32'],
        returns: 'void',
        uses: ['u8', 'setU8'],
        wide: true,
    },
    countReader: {
        convention: 'cdecl',
        params: ['u32', 'i32'],
        returns: 'void',
        uses: ['u32', 'compareExchange'],
        wide: true,
    },
    fread: {
        convention: 'cdecl',
        sig: 'size_t fread(void *buffer, size_t size, size_t count, FILE *stream)',
        params: ['ptr', 'u32', 'u32', 'ptr'],
        returns: 'u32',
        uses: [
            'u8', 'u32', 'setU8', 'ptr', 'copyUp', 'compareExchange', 'exchangePair', 'host',
            'pointerBytes',
        ],
        wide: true,
    },
    fgets: {
        convention: 'cdecl',
        sig: 'char *fgets(char *buffer, int count, FILE *stream)',
        params: ['ptr', 'i32', 'ptr'],
        returns: 'ptr',
        uses: [
            'u8', 'u32', 'setU8', 'ptr', 'copyUp', 'compareExchange', 'exchangePair', 'host',
            'pointerBytes',
        ],
        wide: true,
    },
    moveTo: {
        convention: 'cdecl',
        params: ['u32', 'ptr', 'u32', 'i32', 'u32', 'u32'],
        returns: 'u32',
        uses: ['u32', 'setU32', 'ptr', 'compareExchange', 'exchangePair', 'pointerBytes'],
        wide: true,
    },
    fseek: {
        convention: 'cdecl',
        sig: 'int fseek(FILE *stream, long offset, int origin)',
        params: ['ptr', 'i32', 'u32'],
        returns: 'i32',
        uses: ['u32', 'setU32', 'ptr', 'compareExchange', 'exchangePair', 'host', 'pointerBytes'],
        wide: true,
    },
    _fseeki64: {
        convention: 'cdecl',
        sig: 'int _fseeki64(FILE *stream, __int64 offset, int origin)',
        params: ['ptr', 'i64', 'u32'],
        returns: 'i32',
        uses: [
            'u32', 'setU32', 'ptr', 'compareExchange', 'exchangePair', 'low64', 'high64', 'host',
            'pointerBytes',
        ],
        wide: true,
    },
    rewind: {
        convention: 'cdecl',
        sig: 'void rewind(FILE *stream)',
        params: ['ptr'],
        returns: 'void',
        uses: ['u32', 'setU32', 'ptr', 'compareExchange', 'exchangePair', 'host', 'pointerBytes'],
        wide: true,
    },
    ftell: {
        convention: 'cdecl',
        sig: 'long ftell(FILE *stream)',
        params: ['ptr'],
        returns: 'i32',
        uses: ['u32', 'ptr', 'compareExchange', 'host', 'pointerBytes'],
        wide: true,
    },
    _ftelli64: {
        convention: 'cdecl',
        sig: '__int64 _ftelli64(FILE *stream)',
        params: ['ptr'],
        returns: 'i64',
        uses: ['u32', 'ptr', 'compareExchange', 'int64', 'host', 'pointerBytes'],
        wide: true,
    },
});

export const COMPILED = declareGuestCode('layers/win32/msvcrt/inguest-streams.js', FUNCTIONS, {
    32: ()=>import('./inguest-streams.x86.js'),
    64: ()=>import('./inguest-streams.x64.js'),
});
