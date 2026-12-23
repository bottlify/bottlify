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
    D3DXMatrixMultiply: {
        convention: 'stdcall',
        sig: 'D3DXMATRIX *D3DXMatrixMultiply(D3DXMATRIX *out, const D3DXMATRIX *a, '
            + 'const D3DXMATRIX *b)',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXMatrixTranspose: {
        convention: 'stdcall',
        sig: 'D3DXMATRIX *D3DXMatrixTranspose(D3DXMATRIX *out, const D3DXMATRIX *m)',
        params: ['ptr', 'ptr'],
        returns: 'ptr',
        uses: ['u32', 'setU32'],
        wide: true,
    },
    D3DXMatrixInverse: {
        convention: 'stdcall',
        sig: 'D3DXMATRIX *D3DXMatrixInverse(D3DXMATRIX *out, FLOAT *determinant, '
            + 'const D3DXMATRIX *m)',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXMatrixTranslation: {
        convention: 'stdcall',
        sig: 'D3DXMATRIX *D3DXMatrixTranslation(D3DXMATRIX *out, FLOAT x, FLOAT y, FLOAT z)',
        params: ['ptr', 'f32bits', 'f32bits', 'f32bits'],
        returns: 'ptr',
        uses: ['setU32'],
        wide: true,
    },
    D3DXMatrixOrthoLH: {
        convention: 'stdcall',
        sig: 'D3DXMATRIX *D3DXMatrixOrthoLH(D3DXMATRIX *out, FLOAT w, FLOAT h, FLOAT zn, FLOAT zf)',
        params: ['ptr', 'f32', 'f32', 'f32', 'f32'],
        returns: 'ptr',
        uses: ['setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixPerspectiveLH: {
        convention: 'stdcall',
        sig: 'D3DXMATRIX *D3DXMatrixPerspectiveLH(D3DXMATRIX *out, FLOAT w, FLOAT h, FLOAT zn, '
            + 'FLOAT zf)',
        params: ['ptr', 'f32', 'f32', 'f32', 'f32'],
        returns: 'ptr',
        uses: ['setU32', 'setF32'],
        wide: true,
    },
    D3DXVec4Transform: {
        convention: 'stdcall',
        sig: 'D3DXVECTOR4 *D3DXVec4Transform(D3DXVECTOR4 *out, const D3DXVECTOR4 *v, '
            + 'const D3DXMATRIX *m)',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXVec3Transform: {
        convention: 'stdcall',
        sig: 'D3DXVECTOR4 *D3DXVec3Transform(D3DXVECTOR4 *out, const D3DXVECTOR3 *v, '
            + 'const D3DXMATRIX *m)',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXVec3TransformNormal: {
        convention: 'stdcall',
        sig: 'D3DXVECTOR3 *D3DXVec3TransformNormal(D3DXVECTOR3 *out, const D3DXVECTOR3 *v, '
            + 'const D3DXMATRIX *m)',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXVec3TransformCoord: {
        convention: 'stdcall',
        sig: 'D3DXVECTOR3 *D3DXVec3TransformCoord(D3DXVECTOR3 *out, const D3DXVECTOR3 *v, '
            + 'const D3DXMATRIX *m)',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXVec3TransformCoordArray: {
        convention: 'stdcall',
        sig: 'D3DXVECTOR3 *D3DXVec3TransformCoordArray(D3DXVECTOR3 *out, UINT outStride, '
            + 'const D3DXVECTOR3 *v, UINT vStride, const D3DXMATRIX *m, UINT n)',
        params: ['ptr', 'u32', 'ptr', 'u32', 'ptr', 'u32'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXVec3Normalize: {
        convention: 'stdcall',
        sig: 'D3DXVECTOR3 *D3DXVec3Normalize(D3DXVECTOR3 *out, const D3DXVECTOR3 *v)',
        params: ['ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXGetFVFVertexSize: {
        convention: 'stdcall',
        sig: 'UINT D3DXGetFVFVertexSize(DWORD FVF)',
        params: ['u32'],
        returns: 'u32',
        uses: [],
        wide: true,
    },
});

export const COMPILED = declareGuestCode('layers/win32/d3dx9/inguest.js', FUNCTIONS, {
    32: ()=>import('./inguest.x86.js'),
    64: ()=>import('./inguest.x64.js'),
});
