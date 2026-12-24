/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// inguest-matrix.js's @guestCode functions as the engine reaches them, each width's code
// loaded when a process of that width is made. Written by `npm run build`
// (scripts/build-guest-code.mjs), not edited by hand: a unit test compares.

import { declareGuestCode } from '../../../system/guest-code.js';

const FUNCTIONS = /** @type {const} */ ({
    D3DXMatrixDeterminant: {
        convention: 'stdcall',
        sig: 'FLOAT D3DXMatrixDeterminant(const D3DXMATRIX *m)',
        params: ['ptr'],
        returns: 'f32',
        uses: ['f32'],
        wide: true,
    },
    D3DXMatrixMultiplyTranspose: {
        convention: 'stdcall',
        sig: 'D3DXMATRIX *D3DXMatrixMultiplyTranspose(D3DXMATRIX *out, const D3DXMATRIX *a, '
            + 'const D3DXMATRIX *b)',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXMatrixScaling: {
        convention: 'stdcall',
        sig: 'D3DXMATRIX *D3DXMatrixScaling(D3DXMATRIX *out, FLOAT x, FLOAT y, FLOAT z)',
        params: ['ptr', 'f32bits', 'f32bits', 'f32bits'],
        returns: 'ptr',
        uses: ['setU32'],
        wide: true,
    },
    D3DXMatrixRotationX: {
        convention: 'stdcall',
        sig: 'D3DXMATRIX *D3DXMatrixRotationX(D3DXMATRIX *out, FLOAT angle)',
        params: ['ptr', 'f32'],
        returns: 'ptr',
        uses: ['setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixRotationY: {
        convention: 'stdcall',
        sig: 'D3DXMATRIX *D3DXMatrixRotationY(D3DXMATRIX *out, FLOAT angle)',
        params: ['ptr', 'f32'],
        returns: 'ptr',
        uses: ['setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixRotationZ: {
        convention: 'stdcall',
        sig: 'D3DXMATRIX *D3DXMatrixRotationZ(D3DXMATRIX *out, FLOAT angle)',
        params: ['ptr', 'f32'],
        returns: 'ptr',
        uses: ['setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixRotationAxis: {
        convention: 'stdcall',
        sig: 'D3DXMATRIX *D3DXMatrixRotationAxis(D3DXMATRIX *out, const D3DXVECTOR3 *v, '
            + 'FLOAT angle)',
        params: ['ptr', 'ptr', 'f32'],
        returns: 'ptr',
        uses: ['f32', 'setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixRotationYawPitchRoll: {
        convention: 'stdcall',
        sig: 'D3DXMATRIX *D3DXMatrixRotationYawPitchRoll(D3DXMATRIX *out, FLOAT yaw, FLOAT pitch, '
            + 'FLOAT roll)',
        params: ['ptr', 'f32', 'f32', 'f32'],
        returns: 'ptr',
        uses: ['setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixRotationQuaternion: {
        convention: 'stdcall',
        sig: 'D3DXMATRIX *D3DXMatrixRotationQuaternion(D3DXMATRIX *out, const D3DXQUATERNION *q)',
        params: ['ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixLookAtLH: {
        convention: 'stdcall',
        sig: 'D3DXMATRIX *D3DXMatrixLookAtLH(D3DXMATRIX *out, const D3DXVECTOR3 *eye, '
            + 'const D3DXVECTOR3 *at, const D3DXVECTOR3 *up)',
        params: ['ptr', 'ptr', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixLookAtRH: {
        convention: 'stdcall',
        sig: 'D3DXMATRIX *D3DXMatrixLookAtRH(D3DXMATRIX *out, const D3DXVECTOR3 *eye, '
            + 'const D3DXVECTOR3 *at, const D3DXVECTOR3 *up)',
        params: ['ptr', 'ptr', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixPerspectiveFovLH: {
        convention: 'stdcall',
        sig: 'D3DXMATRIX *D3DXMatrixPerspectiveFovLH(D3DXMATRIX *out, FLOAT fovy, FLOAT aspect, '
            + 'FLOAT zn, FLOAT zf)',
        params: ['ptr', 'f32', 'f32', 'f32', 'f32'],
        returns: 'ptr',
        uses: ['setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixPerspectiveFovRH: {
        convention: 'stdcall',
        sig: 'D3DXMATRIX *D3DXMatrixPerspectiveFovRH(D3DXMATRIX *out, FLOAT fovy, FLOAT aspect, '
            + 'FLOAT zn, FLOAT zf)',
        params: ['ptr', 'f32', 'f32', 'f32', 'f32'],
        returns: 'ptr',
        uses: ['setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixPerspectiveRH: {
        convention: 'stdcall',
        sig: 'D3DXMATRIX *D3DXMatrixPerspectiveRH(D3DXMATRIX *out, FLOAT w, FLOAT h, FLOAT zn, '
            + 'FLOAT zf)',
        params: ['ptr', 'f32', 'f32', 'f32', 'f32'],
        returns: 'ptr',
        uses: ['setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixPerspectiveOffCenterLH: {
        convention: 'stdcall',
        sig: 'D3DXMATRIX *D3DXMatrixPerspectiveOffCenterLH(D3DXMATRIX *out, FLOAT l, FLOAT r, '
            + 'FLOAT b, FLOAT t, FLOAT zn, FLOAT zf)',
        params: ['ptr', 'f32', 'f32', 'f32', 'f32', 'f32', 'f32'],
        returns: 'ptr',
        uses: ['setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixPerspectiveOffCenterRH: {
        convention: 'stdcall',
        sig: 'D3DXMATRIX *D3DXMatrixPerspectiveOffCenterRH(D3DXMATRIX *out, FLOAT l, FLOAT r, '
            + 'FLOAT b, FLOAT t, FLOAT zn, FLOAT zf)',
        params: ['ptr', 'f32', 'f32', 'f32', 'f32', 'f32', 'f32'],
        returns: 'ptr',
        uses: ['setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixOrthoRH: {
        convention: 'stdcall',
        sig: 'D3DXMATRIX *D3DXMatrixOrthoRH(D3DXMATRIX *out, FLOAT w, FLOAT h, FLOAT zn, FLOAT zf)',
        params: ['ptr', 'f32', 'f32', 'f32', 'f32'],
        returns: 'ptr',
        uses: ['setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixOrthoOffCenterLH: {
        convention: 'stdcall',
        sig: 'D3DXMATRIX *D3DXMatrixOrthoOffCenterLH(D3DXMATRIX *out, FLOAT l, FLOAT r, FLOAT b, '
            + 'FLOAT t, FLOAT zn, FLOAT zf)',
        params: ['ptr', 'f32', 'f32', 'f32', 'f32', 'f32', 'f32'],
        returns: 'ptr',
        uses: ['setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixOrthoOffCenterRH: {
        convention: 'stdcall',
        sig: 'D3DXMATRIX *D3DXMatrixOrthoOffCenterRH(D3DXMATRIX *out, FLOAT l, FLOAT r, FLOAT b, '
            + 'FLOAT t, FLOAT zn, FLOAT zf)',
        params: ['ptr', 'f32', 'f32', 'f32', 'f32', 'f32', 'f32'],
        returns: 'ptr',
        uses: ['setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixReflect: {
        convention: 'stdcall',
        sig: 'D3DXMATRIX *D3DXMatrixReflect(D3DXMATRIX *out, const D3DXPLANE *plane)',
        params: ['ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixShadow: {
        convention: 'stdcall',
        sig: 'D3DXMATRIX *D3DXMatrixShadow(D3DXMATRIX *out, const D3DXVECTOR4 *light, '
            + 'const D3DXPLANE *plane)',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXMatrixAffineTransformation: {
        convention: 'stdcall',
        sig: 'D3DXMATRIX *D3DXMatrixAffineTransformation(D3DXMATRIX *out, FLOAT scaling, '
            + 'const D3DXVECTOR3 *center, const D3DXQUATERNION *rotation, '
            + 'const D3DXVECTOR3 *translation)',
        params: ['ptr', 'f32', 'ptr', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixTransformation: {
        convention: 'stdcall',
        sig: 'D3DXMATRIX *D3DXMatrixTransformation(D3DXMATRIX *out, '
            + 'const D3DXVECTOR3 *scalingCenter, const D3DXQUATERNION *scalingRotation, '
            + 'const D3DXVECTOR3 *scaling, const D3DXVECTOR3 *rotationCenter, '
            + 'const D3DXQUATERNION *rotation, const D3DXVECTOR3 *translation)',
        params: ['ptr', 'ptr', 'ptr', 'ptr', 'ptr', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixAffineTransformation2D: {
        convention: 'stdcall',
        sig: 'D3DXMATRIX *D3DXMatrixAffineTransformation2D(D3DXMATRIX *out, FLOAT scaling, '
            + 'const D3DXVECTOR2 *center, FLOAT angle, const D3DXVECTOR2 *translation)',
        params: ['ptr', 'f32', 'ptr', 'f32', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixTransformation2D: {
        convention: 'stdcall',
        sig: 'D3DXMATRIX *D3DXMatrixTransformation2D(D3DXMATRIX *out, '
            + 'const D3DXVECTOR2 *scalingCenter, FLOAT scalingRotation, '
            + 'const D3DXVECTOR2 *scaling, const D3DXVECTOR2 *rotationCenter, FLOAT rotation, '
            + 'const D3DXVECTOR2 *translation)',
        params: ['ptr', 'ptr', 'f32', 'ptr', 'ptr', 'f32', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setU32', 'setF32'],
        wide: true,
    },
    D3DXMatrixDecompose: {
        convention: 'stdcall',
        sig: 'HRESULT D3DXMatrixDecompose(D3DXVECTOR3 *scale, D3DXQUATERNION *rotation, '
            + 'D3DXVECTOR3 *translation, const D3DXMATRIX *m)',
        params: ['ptr', 'ptr', 'ptr', 'ptr'],
        returns: 'i32',
        uses: ['f32', 'u32', 'setU32', 'setF32'],
        wide: true,
    },
});

export const COMPILED = declareGuestCode('layers/win32/d3dx9/inguest-matrix.js', FUNCTIONS, {
    32: ()=>import('./inguest-matrix.x86.js'),
    64: ()=>import('./inguest-matrix.x64.js'),
});
