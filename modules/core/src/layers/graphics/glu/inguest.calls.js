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
    gluPerspectiveMatrix: {
        convention: 'stdcall',
        params: ['ptr', 'f64', 'f64', 'f64', 'f64'],
        returns: 'u32',
        uses: ['setF64'],
        wide: true,
    },
    gluLookAtMatrix: {
        convention: 'stdcall',
        params: ['ptr', 'f64', 'f64', 'f64', 'f64', 'f64', 'f64', 'f64', 'f64', 'f64'],
        returns: 'void',
        uses: ['setF64'],
        wide: true,
    },
    gluPickMatrixArgs: {
        convention: 'stdcall',
        params: ['ptr', 'f64', 'f64', 'f64', 'f64', 'ptr'],
        returns: 'u32',
        uses: ['i32', 'setF64'],
        wide: true,
    },
    gluProject: {
        convention: 'stdcall',
        sig: 'GLint gluProject(GLdouble objX, GLdouble objY, GLdouble objZ, '
            + 'const GLdouble *model, const GLdouble *proj, const GLint *viewport, '
            + 'GLdouble *winX, GLdouble *winY, GLdouble *winZ)',
        params: ['f64', 'f64', 'f64', 'ptr', 'ptr', 'ptr', 'ptr', 'ptr', 'ptr'],
        returns: 'i32',
        uses: ['f64', 'i32', 'setF64'],
        wide: true,
    },
    gluUnProjectPoint: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr', 'ptr', 'f64', 'f64', 'f64', 'f64', 'f64', 'f64'],
        returns: 'u32',
        uses: ['f64', 'i32', 'setF64'],
        wide: true,
    },
    gluUnProjectDivide: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr', 'ptr'],
        returns: 'i32',
        uses: ['f64', 'setF64'],
        wide: true,
    },
    gluUnProjectStore: {
        convention: 'stdcall',
        params: ['ptr', 'ptr', 'ptr', 'ptr', 'ptr'],
        returns: 'i32',
        uses: ['u32', 'setU32'],
        wide: true,
    },
    gluCheckExtension: {
        convention: 'stdcall',
        sig: 'GLint gluCheckExtension(const GLubyte *extName, const GLubyte *extString)',
        params: ['ptr', 'ptr'],
        returns: 'u32',
        uses: ['u8'],
        wide: true,
    },
});

export const COMPILED = declareGuestCode('layers/graphics/glu/inguest.js', FUNCTIONS, {
    32: ()=>import('./inguest.x86.js'),
    64: ()=>import('./inguest.x64.js'),
});
