/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// gl-inguest.js's @guestCode functions as the engine reaches them, each width's code
// loaded when a process of that width is made. Written by `npm run build`
// (scripts/build-guest-code.mjs), not edited by hand: a unit test compares.

import { declareGuestCode } from '../../../system/guest-code.js';

const FUNCTIONS = /** @type {const} */ ({
    glDrawArrays: {
        convention: 'stdcall',
        sig: 'void glDrawArrays(GLenum mode, GLint first, GLsizei count)',
        params: ['u32', 'u32', 'u32'],
        returns: 'void',
        uses: ['u8', 'u32', 'setU32', 'copyUp', 'compareExchange', 'teb', 'host', 'pointerBytes'],
        wide: true,
    },
    glDrawElements: {
        convention: 'stdcall',
        sig: 'void glDrawElements(GLenum mode, GLsizei count, GLenum type, const void *indices)',
        params: ['u32', 'u32', 'u32', 'ptr'],
        returns: 'void',
        uses: [
            'u8', 'u16', 'u32', 'setU32', 'copyUp', 'compareExchange', 'teb', 'host',
            'pointerBytes',
        ],
        wide: true,
    },
    glTexSubImage2D: {
        convention: 'stdcall',
        sig: 'void glTexSubImage2D(GLenum target, GLint level, GLint x, GLint y, GLsizei width, '
            + 'GLsizei height, GLenum format, GLenum type, const void *pixels)',
        params: ['u32', 'u32', 'u32', 'u32', 'u32', 'u32', 'u32', 'u32', 'ptr'],
        returns: 'void',
        uses: ['u8', 'u32', 'setU32', 'copyUp', 'compareExchange', 'teb', 'host', 'pointerBytes'],
        wide: true,
    },
    glGetError: {
        convention: 'stdcall',
        sig: 'GLenum glGetError()',
        params: [],
        returns: 'u32',
        uses: ['u32', 'teb', 'host', 'pointerBytes'],
        wide: true,
    },
});

export const COMPILED = declareGuestCode('layers/graphics/seam/gl-inguest.js', FUNCTIONS, {
    32: ()=>import('./gl-inguest.x86.js'),
    64: ()=>import('./gl-inguest.x64.js'),
});
