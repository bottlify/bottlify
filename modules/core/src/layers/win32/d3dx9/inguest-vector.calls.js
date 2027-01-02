/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// inguest-vector.js's @guestCode functions as the engine reaches them, each width's code
// loaded when a process of that width is made. Written by `npm run build`
// (scripts/build-guest-code.mjs), not edited by hand: a unit test compares.

import { declareGuestCode } from '../../../system/guest-code.js';

const FUNCTIONS = /** @type {const} */ ({
    D3DXVec2Normalize: {
        convention: 'stdcall',
        sig: 'D3DXVECTOR2 *D3DXVec2Normalize(D3DXVECTOR2 *out, const D3DXVECTOR2 *v)',
        params: ['ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXVec4Normalize: {
        convention: 'stdcall',
        sig: 'D3DXVECTOR4 *D3DXVec4Normalize(D3DXVECTOR4 *out, const D3DXVECTOR4 *v)',
        params: ['ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXVec2Hermite: {
        convention: 'stdcall',
        sig: 'D3DXVECTOR2 *D3DXVec2Hermite(D3DXVECTOR2 *out, const D3DXVECTOR2 *v1, '
            + 'const D3DXVECTOR2 *t1, const D3DXVECTOR2 *v2, const D3DXVECTOR2 *t2, FLOAT s)',
        params: ['ptr', 'ptr', 'ptr', 'ptr', 'ptr', 'f32'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXVec2CatmullRom: {
        convention: 'stdcall',
        sig: 'D3DXVECTOR2 *D3DXVec2CatmullRom(D3DXVECTOR2 *out, const D3DXVECTOR2 *v0, '
            + 'const D3DXVECTOR2 *v1, const D3DXVECTOR2 *v2, const D3DXVECTOR2 *v3, FLOAT s)',
        params: ['ptr', 'ptr', 'ptr', 'ptr', 'ptr', 'f32'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXVec2BaryCentric: {
        convention: 'stdcall',
        sig: 'D3DXVECTOR2 *D3DXVec2BaryCentric(D3DXVECTOR2 *out, const D3DXVECTOR2 *v1, '
            + 'const D3DXVECTOR2 *v2, const D3DXVECTOR2 *v3, FLOAT f, FLOAT g)',
        params: ['ptr', 'ptr', 'ptr', 'ptr', 'f32', 'f32'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXVec3Hermite: {
        convention: 'stdcall',
        sig: 'D3DXVECTOR3 *D3DXVec3Hermite(D3DXVECTOR3 *out, const D3DXVECTOR3 *v1, '
            + 'const D3DXVECTOR3 *t1, const D3DXVECTOR3 *v2, const D3DXVECTOR3 *t2, FLOAT s)',
        params: ['ptr', 'ptr', 'ptr', 'ptr', 'ptr', 'f32'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXVec3CatmullRom: {
        convention: 'stdcall',
        sig: 'D3DXVECTOR3 *D3DXVec3CatmullRom(D3DXVECTOR3 *out, const D3DXVECTOR3 *v0, '
            + 'const D3DXVECTOR3 *v1, const D3DXVECTOR3 *v2, const D3DXVECTOR3 *v3, FLOAT s)',
        params: ['ptr', 'ptr', 'ptr', 'ptr', 'ptr', 'f32'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXVec3BaryCentric: {
        convention: 'stdcall',
        sig: 'D3DXVECTOR3 *D3DXVec3BaryCentric(D3DXVECTOR3 *out, const D3DXVECTOR3 *v1, '
            + 'const D3DXVECTOR3 *v2, const D3DXVECTOR3 *v3, FLOAT f, FLOAT g)',
        params: ['ptr', 'ptr', 'ptr', 'ptr', 'f32', 'f32'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXVec4Hermite: {
        convention: 'stdcall',
        sig: 'D3DXVECTOR4 *D3DXVec4Hermite(D3DXVECTOR4 *out, const D3DXVECTOR4 *v1, '
            + 'const D3DXVECTOR4 *t1, const D3DXVECTOR4 *v2, const D3DXVECTOR4 *t2, FLOAT s)',
        params: ['ptr', 'ptr', 'ptr', 'ptr', 'ptr', 'f32'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXVec4CatmullRom: {
        convention: 'stdcall',
        sig: 'D3DXVECTOR4 *D3DXVec4CatmullRom(D3DXVECTOR4 *out, const D3DXVECTOR4 *v0, '
            + 'const D3DXVECTOR4 *v1, const D3DXVECTOR4 *v2, const D3DXVECTOR4 *v3, FLOAT s)',
        params: ['ptr', 'ptr', 'ptr', 'ptr', 'ptr', 'f32'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXVec4BaryCentric: {
        convention: 'stdcall',
        sig: 'D3DXVECTOR4 *D3DXVec4BaryCentric(D3DXVECTOR4 *out, const D3DXVECTOR4 *v1, '
            + 'const D3DXVECTOR4 *v2, const D3DXVECTOR4 *v3, FLOAT f, FLOAT g)',
        params: ['ptr', 'ptr', 'ptr', 'ptr', 'f32', 'f32'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXVec2Transform: {
        convention: 'stdcall',
        sig: 'D3DXVECTOR4 *D3DXVec2Transform(D3DXVECTOR4 *out, const D3DXVECTOR2 *v, '
            + 'const D3DXMATRIX *m)',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXVec2TransformCoord: {
        convention: 'stdcall',
        sig: 'D3DXVECTOR2 *D3DXVec2TransformCoord(D3DXVECTOR2 *out, const D3DXVECTOR2 *v, '
            + 'const D3DXMATRIX *m)',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXVec2TransformNormal: {
        convention: 'stdcall',
        sig: 'D3DXVECTOR2 *D3DXVec2TransformNormal(D3DXVECTOR2 *out, const D3DXVECTOR2 *v, '
            + 'const D3DXMATRIX *m)',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXVec2TransformArray: {
        convention: 'stdcall',
        sig: 'D3DXVECTOR4 *D3DXVec2TransformArray(D3DXVECTOR4 *out, UINT outStride, '
            + 'const D3DXVECTOR2 *v, UINT vStride, const D3DXMATRIX *m, UINT n)',
        params: ['ptr', 'u32', 'ptr', 'u32', 'ptr', 'u32'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXVec2TransformCoordArray: {
        convention: 'stdcall',
        sig: 'D3DXVECTOR2 *D3DXVec2TransformCoordArray(D3DXVECTOR2 *out, UINT outStride, '
            + 'const D3DXVECTOR2 *v, UINT vStride, const D3DXMATRIX *m, UINT n)',
        params: ['ptr', 'u32', 'ptr', 'u32', 'ptr', 'u32'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXVec2TransformNormalArray: {
        convention: 'stdcall',
        sig: 'D3DXVECTOR2 *D3DXVec2TransformNormalArray(D3DXVECTOR2 *out, UINT outStride, '
            + 'const D3DXVECTOR2 *v, UINT vStride, const D3DXMATRIX *m, UINT n)',
        params: ['ptr', 'u32', 'ptr', 'u32', 'ptr', 'u32'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXVec3TransformArray: {
        convention: 'stdcall',
        sig: 'D3DXVECTOR4 *D3DXVec3TransformArray(D3DXVECTOR4 *out, UINT outStride, '
            + 'const D3DXVECTOR3 *v, UINT vStride, const D3DXMATRIX *m, UINT n)',
        params: ['ptr', 'u32', 'ptr', 'u32', 'ptr', 'u32'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXVec3TransformNormalArray: {
        convention: 'stdcall',
        sig: 'D3DXVECTOR3 *D3DXVec3TransformNormalArray(D3DXVECTOR3 *out, UINT outStride, '
            + 'const D3DXVECTOR3 *v, UINT vStride, const D3DXMATRIX *m, UINT n)',
        params: ['ptr', 'u32', 'ptr', 'u32', 'ptr', 'u32'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXVec4TransformArray: {
        convention: 'stdcall',
        sig: 'D3DXVECTOR4 *D3DXVec4TransformArray(D3DXVECTOR4 *out, UINT outStride, '
            + 'const D3DXVECTOR4 *v, UINT vStride, const D3DXMATRIX *m, UINT n)',
        params: ['ptr', 'u32', 'ptr', 'u32', 'ptr', 'u32'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXPlaneTransformArray: {
        convention: 'stdcall',
        sig: 'D3DXPLANE *D3DXPlaneTransformArray(D3DXPLANE *out, UINT outStride, '
            + 'const D3DXPLANE *v, UINT vStride, const D3DXMATRIX *m, UINT n)',
        params: ['ptr', 'u32', 'ptr', 'u32', 'ptr', 'u32'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXVec3Project: {
        convention: 'stdcall',
        sig: 'D3DXVECTOR3 *D3DXVec3Project(D3DXVECTOR3 *out, const D3DXVECTOR3 *v, '
            + 'const D3DVIEWPORT9 *viewport, const D3DXMATRIX *projection, '
            + 'const D3DXMATRIX *view, const D3DXMATRIX *world)',
        params: ['ptr', 'ptr', 'ptr', 'ptr', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'u32', 'setF32'],
        wide: true,
    },
    D3DXVec3ProjectArray: {
        convention: 'stdcall',
        sig: 'D3DXVECTOR3 *D3DXVec3ProjectArray(D3DXVECTOR3 *out, UINT outStride, '
            + 'const D3DXVECTOR3 *v, UINT vStride, const D3DVIEWPORT9 *viewport, '
            + 'const D3DXMATRIX *projection, const D3DXMATRIX *view, const D3DXMATRIX *world, '
            + 'UINT n)',
        params: ['ptr', 'u32', 'ptr', 'u32', 'ptr', 'ptr', 'ptr', 'ptr', 'u32'],
        returns: 'ptr',
        uses: ['f32', 'u32', 'setF32'],
        wide: true,
    },
    D3DXVec3Unproject: {
        convention: 'stdcall',
        sig: 'D3DXVECTOR3 *D3DXVec3Unproject(D3DXVECTOR3 *out, const D3DXVECTOR3 *v, '
            + 'const D3DVIEWPORT9 *viewport, const D3DXMATRIX *projection, '
            + 'const D3DXMATRIX *view, const D3DXMATRIX *world)',
        params: ['ptr', 'ptr', 'ptr', 'ptr', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'u32', 'setF32'],
        wide: true,
    },
    D3DXVec3UnprojectArray: {
        convention: 'stdcall',
        sig: 'D3DXVECTOR3 *D3DXVec3UnprojectArray(D3DXVECTOR3 *out, UINT outStride, '
            + 'const D3DXVECTOR3 *v, UINT vStride, const D3DVIEWPORT9 *viewport, '
            + 'const D3DXMATRIX *projection, const D3DXMATRIX *view, const D3DXMATRIX *world, '
            + 'UINT n)',
        params: ['ptr', 'u32', 'ptr', 'u32', 'ptr', 'ptr', 'ptr', 'ptr', 'u32'],
        returns: 'ptr',
        uses: ['f32', 'u32', 'setF32'],
        wide: true,
    },
    D3DXVec4Cross: {
        convention: 'stdcall',
        sig: 'D3DXVECTOR4 *D3DXVec4Cross(D3DXVECTOR4 *out, const D3DXVECTOR4 *u, '
            + 'const D3DXVECTOR4 *v, const D3DXVECTOR4 *w)',
        params: ['ptr', 'ptr', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXPlaneFromPointNormal: {
        convention: 'stdcall',
        sig: 'D3DXPLANE *D3DXPlaneFromPointNormal(D3DXPLANE *out, const D3DXVECTOR3 *point, '
            + 'const D3DXVECTOR3 *normal)',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'u32', 'setU32', 'setF32'],
        wide: true,
    },
    D3DXPlaneFromPoints: {
        convention: 'stdcall',
        sig: 'D3DXPLANE *D3DXPlaneFromPoints(D3DXPLANE *out, const D3DXVECTOR3 *v1, '
            + 'const D3DXVECTOR3 *v2, const D3DXVECTOR3 *v3)',
        params: ['ptr', 'ptr', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXPlaneIntersectLine: {
        convention: 'stdcall',
        sig: 'D3DXVECTOR3 *D3DXPlaneIntersectLine(D3DXVECTOR3 *out, const D3DXPLANE *plane, '
            + 'const D3DXVECTOR3 *v1, const D3DXVECTOR3 *v2)',
        params: ['ptr', 'ptr', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXPlaneNormalize: {
        convention: 'stdcall',
        sig: 'D3DXPLANE *D3DXPlaneNormalize(D3DXPLANE *out, const D3DXPLANE *plane)',
        params: ['ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXPlaneTransform: {
        convention: 'stdcall',
        sig: 'D3DXPLANE *D3DXPlaneTransform(D3DXPLANE *out, const D3DXPLANE *plane, '
            + 'const D3DXMATRIX *m)',
        params: ['ptr', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXColorAdjustContrast: {
        convention: 'stdcall',
        sig: 'D3DXCOLOR *D3DXColorAdjustContrast(D3DXCOLOR *out, const D3DXCOLOR *color, FLOAT s)',
        params: ['ptr', 'ptr', 'f32'],
        returns: 'ptr',
        uses: ['f32', 'u32', 'setU32', 'setF32'],
        wide: true,
    },
    D3DXColorAdjustSaturation: {
        convention: 'stdcall',
        sig: 'D3DXCOLOR *D3DXColorAdjustSaturation(D3DXCOLOR *out, const D3DXCOLOR *color, '
            + 'FLOAT s)',
        params: ['ptr', 'ptr', 'f32'],
        returns: 'ptr',
        uses: ['f32', 'u32', 'setU32', 'setF32'],
        wide: true,
    },
    D3DXFresnelTerm: {
        convention: 'stdcall',
        sig: 'FLOAT D3DXFresnelTerm(FLOAT costheta, FLOAT refractionindex)',
        params: ['f32', 'f32'],
        returns: 'f32',
        uses: [],
        wide: true,
    },
    D3DXFloat32To16Array: {
        convention: 'stdcall',
        sig: 'D3DXFLOAT16 *D3DXFloat32To16Array(D3DXFLOAT16 *out, const FLOAT *in, UINT n)',
        params: ['ptr', 'ptr', 'u32'],
        returns: 'ptr',
        uses: ['u32', 'setU16'],
        wide: true,
    },
    D3DXFloat16To32Array: {
        convention: 'stdcall',
        sig: 'FLOAT *D3DXFloat16To32Array(FLOAT *out, const D3DXFLOAT16 *in, UINT n)',
        params: ['ptr', 'ptr', 'u32'],
        returns: 'ptr',
        uses: ['u16', 'setU32'],
        wide: true,
    },
    D3DXSHAdd: {
        convention: 'stdcall',
        sig: 'FLOAT *D3DXSHAdd(FLOAT *out, UINT order, const FLOAT *a, const FLOAT *b)',
        params: ['ptr', 'u32', 'ptr', 'ptr'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXSHScale: {
        convention: 'stdcall',
        sig: 'FLOAT *D3DXSHScale(FLOAT *out, UINT order, const FLOAT *a, FLOAT scale)',
        params: ['ptr', 'u32', 'ptr', 'f32'],
        returns: 'ptr',
        uses: ['f32', 'setF32'],
        wide: true,
    },
    D3DXSHDot: {
        convention: 'stdcall',
        sig: 'FLOAT D3DXSHDot(UINT order, const FLOAT *a, const FLOAT *b)',
        params: ['u32', 'ptr', 'ptr'],
        returns: 'f32',
        uses: ['f32'],
        wide: true,
    },
    D3DXBoxBoundProbe: {
        convention: 'stdcall',
        sig: 'BOOL D3DXBoxBoundProbe(const D3DXVECTOR3 *min, const D3DXVECTOR3 *max, '
            + 'const D3DXVECTOR3 *position, const D3DXVECTOR3 *direction)',
        params: ['ptr', 'ptr', 'ptr', 'ptr'],
        returns: 'i32',
        uses: ['f32'],
        wide: true,
    },
    D3DXSphereBoundProbe: {
        convention: 'stdcall',
        sig: 'BOOL D3DXSphereBoundProbe(const D3DXVECTOR3 *center, FLOAT radius, '
            + 'const D3DXVECTOR3 *position, const D3DXVECTOR3 *direction)',
        params: ['ptr', 'f32', 'ptr', 'ptr'],
        returns: 'i32',
        uses: ['f32'],
        wide: true,
    },
    D3DXIntersectTri: {
        convention: 'stdcall',
        sig: 'BOOL D3DXIntersectTri(const D3DXVECTOR3 *p0, const D3DXVECTOR3 *p1, '
            + 'const D3DXVECTOR3 *p2, const D3DXVECTOR3 *position, const D3DXVECTOR3 *direction, '
            + 'FLOAT *pU, FLOAT *pV, FLOAT *pDist)',
        params: ['ptr', 'ptr', 'ptr', 'ptr', 'ptr', 'ptr', 'ptr', 'ptr'],
        returns: 'i32',
        uses: ['f32', 'setF32'],
        wide: true,
    },
});

export const COMPILED = declareGuestCode('layers/win32/d3dx9/inguest-vector.js', FUNCTIONS, {
    32: ()=>import('./inguest-vector.x86.js'),
    64: ()=>import('./inguest-vector.x64.js'),
});
