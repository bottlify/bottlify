/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// inguest-rects.js's @guestCode functions as the engine reaches them, each width's code
// loaded when a process of that width is made. Written by `npm run build`
// (scripts/build-guest-code.mjs), not edited by hand: a unit test compares.

import { declareGuestCode } from '../../../system/guest-code.js';

const FUNCTIONS = /** @type {const} */ ({
    SetRect: {
        convention: 'stdcall',
        sig: 'BOOL SetRect(LPRECT lprc, int xLeft, int yTop, int xRight, int yBottom)',
        params: ['ptr', 'i32', 'i32', 'i32', 'i32'],
        returns: 'i32',
        uses: ['setU32', 'host'],
        wide: true,
    },
    SetRectEmpty: {
        convention: 'stdcall',
        sig: 'BOOL SetRectEmpty(LPRECT lprc)',
        params: ['ptr'],
        returns: 'i32',
        uses: ['setU32', 'host'],
        wide: true,
    },
    CopyRect: {
        convention: 'stdcall',
        sig: 'BOOL CopyRect(LPRECT lprcDst, const RECT *lprcSrc)',
        params: ['ptr', 'ptr'],
        returns: 'i32',
        uses: ['u32', 'setU32', 'host'],
        wide: true,
    },
    EqualRect: {
        convention: 'stdcall',
        sig: 'BOOL EqualRect(const RECT *lprc1, const RECT *lprc2)',
        params: ['ptr', 'ptr'],
        returns: 'i32',
        uses: ['u32', 'host'],
        wide: true,
    },
    OffsetRect: {
        convention: 'stdcall',
        sig: 'BOOL OffsetRect(LPRECT lprc, int dx, int dy)',
        params: ['ptr', 'i32', 'i32'],
        returns: 'i32',
        uses: ['i32', 'setU32', 'host'],
        wide: true,
    },
    InflateRect: {
        convention: 'stdcall',
        sig: 'BOOL InflateRect(LPRECT lprc, int dx, int dy)',
        params: ['ptr', 'i32', 'i32'],
        returns: 'i32',
        uses: ['i32', 'setU32', 'host'],
        wide: true,
    },
    PtInRect: {
        convention: 'stdcall',
        sig: 'BOOL PtInRect(const RECT *lprc, POINT pt)',
        params: ['ptr', 'i64'],
        returns: 'i32',
        uses: ['i32', 'low64', 'high64', 'host'],
        wide: true,
    },
    IsRectEmpty: {
        convention: 'stdcall',
        sig: 'BOOL IsRectEmpty(const RECT *lprc)',
        params: ['ptr'],
        returns: 'i32',
        uses: ['i32', 'host'],
        wide: true,
    },
    IntersectRect: {
        convention: 'stdcall',
        sig: 'BOOL IntersectRect(LPRECT lprcDst, const RECT *lprcSrc1, const RECT *lprcSrc2)',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'i32',
        uses: ['i32', 'setU32', 'host'],
        wide: true,
    },
    UnionRect: {
        convention: 'stdcall',
        sig: 'BOOL UnionRect(LPRECT lprcDst, const RECT *lprcSrc1, const RECT *lprcSrc2)',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'i32',
        uses: ['i32', 'setU32', 'host'],
        wide: true,
    },
});

export const COMPILED = declareGuestCode('layers/win32/user32/inguest-rects.js', FUNCTIONS, {
    32: ()=>import('./inguest-rects.x86.js'),
    64: ()=>import('./inguest-rects.x64.js'),
});
