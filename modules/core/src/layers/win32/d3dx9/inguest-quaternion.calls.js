/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// inguest-quaternion.js's @guestCode functions as the engine reaches them, each width's code
// loaded when a process of that width is made. Written by `npm run build`
// (scripts/build-guest-code.mjs), not edited by hand: a unit test compares.

import { declareGuestCode } from '../../../system/guest-code.js';

const FUNCTIONS = /** @type {const} */ ({
    D3DXQuaternionMultiply: {
        convention: 'stdcall',
        sig: 'D3DXQUATERNION *D3DXQuaternionMultiply(D3DXQUATERNION *out, '
            + 'const D3DXQUATERNION *a, const D3DXQUATERNION *b)',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXQuaternionNormalize: {
        convention: 'stdcall',
        sig: 'D3DXQUATERNION *D3DXQuaternionNormalize(D3DXQUATERNION *out, '
            + 'const D3DXQUATERNION *q)',
        params: ['ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXQuaternionInverse: {
        convention: 'stdcall',
        sig: 'D3DXQUATERNION *D3DXQuaternionInverse(D3DXQUATERNION *out, const D3DXQUATERNION *q)',
        params: ['ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXQuaternionLn: {
        convention: 'stdcall',
        sig: 'D3DXQUATERNION *D3DXQuaternionLn(D3DXQUATERNION *out, const D3DXQUATERNION *q)',
        params: ['ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setU32', 'setF32'],
        wide: true,
    },
    D3DXQuaternionExp: {
        convention: 'stdcall',
        sig: 'D3DXQUATERNION *D3DXQuaternionExp(D3DXQUATERNION *out, const D3DXQUATERNION *q)',
        params: ['ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXQuaternionRotationAxis: {
        convention: 'stdcall',
        sig: 'D3DXQUATERNION *D3DXQuaternionRotationAxis(D3DXQUATERNION *out, '
            + 'const D3DXVECTOR3 *v, FLOAT angle)',
        params: ['ptr', 'ptr', 'f32'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXQuaternionRotationYawPitchRoll: {
        convention: 'stdcall',
        sig: 'D3DXQUATERNION *D3DXQuaternionRotationYawPitchRoll(D3DXQUATERNION *out, FLOAT yaw, '
            + 'FLOAT pitch, FLOAT roll)',
        params: ['ptr', 'f32', 'f32', 'f32'],
        returns: 'ptr',
        uses: ['setF32'],
        wide: true,
    },
    D3DXQuaternionRotationMatrix: {
        convention: 'stdcall',
        sig: 'D3DXQUATERNION *D3DXQuaternionRotationMatrix(D3DXQUATERNION *out, '
            + 'const D3DXMATRIX *m)',
        params: ['ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXQuaternionToAxisAngle: {
        convention: 'stdcall',
        sig: 'void D3DXQuaternionToAxisAngle(const D3DXQUATERNION *q, D3DXVECTOR3 *axis, '
            + 'FLOAT *angle)',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'void',
        uses: ['f32', 'u32', 'setU32', 'setF32'],
        wide: true,
    },
    D3DXQuaternionSlerp: {
        convention: 'stdcall',
        sig: 'D3DXQUATERNION *D3DXQuaternionSlerp(D3DXQUATERNION *out, const D3DXQUATERNION *q1, '
            + 'const D3DXQUATERNION *q2, FLOAT t)',
        params: ['ptr', 'ptr', 'ptr', 'f32'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXQuaternionSquad: {
        convention: 'stdcall',
        sig: 'D3DXQUATERNION *D3DXQuaternionSquad(D3DXQUATERNION *out, const D3DXQUATERNION *q1, '
            + 'const D3DXQUATERNION *a, const D3DXQUATERNION *b, const D3DXQUATERNION *c, FLOAT t)',
        params: ['ptr', 'ptr', 'ptr', 'ptr', 'ptr', 'f32'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXQuaternionBaryCentric: {
        convention: 'stdcall',
        sig: 'D3DXQUATERNION *D3DXQuaternionBaryCentric(D3DXQUATERNION *out, '
            + 'const D3DXQUATERNION *q1, const D3DXQUATERNION *q2, const D3DXQUATERNION *q3, '
            + 'FLOAT f, FLOAT g)',
        params: ['ptr', 'ptr', 'ptr', 'ptr', 'f32', 'f32'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXQuaternionSquadSetup: {
        convention: 'stdcall',
        sig: 'void D3DXQuaternionSquadSetup(D3DXQUATERNION *aOut, D3DXQUATERNION *bOut, '
            + 'D3DXQUATERNION *cOut, const D3DXQUATERNION *q0, const D3DXQUATERNION *q1, '
            + 'const D3DXQUATERNION *q2, const D3DXQUATERNION *q3)',
        params: ['ptr', 'ptr', 'ptr', 'ptr', 'ptr', 'ptr', 'ptr'],
        returns: 'void',
        uses: ['f32', 'setF32'],
        wide: true,
    },
});

export const COMPILED = declareGuestCode('layers/win32/d3dx9/inguest-quaternion.js', FUNCTIONS, {
    32: ()=>import('./inguest-quaternion.x86.js'),
    64: ()=>import('./inguest-quaternion.x64.js'),
});
