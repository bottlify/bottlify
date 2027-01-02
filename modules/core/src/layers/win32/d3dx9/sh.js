/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { bitsFloat } from '../../../system/floats.js';
import { guestFields } from '../../../system/port.js';
import { texelReader } from './texel-floats.js';
import { LOCKED_RECT_BYTES, TEXTURE, createDeviceCalls } from './device.js';

/**
 * D3DX's spherical harmonics: lights, products and rotations of functions over the sphere
 * given by order * order coefficients, band l's 2l + 1 at l * l in the order of m.
 *
 * The basis is the real one with the sign (-1)^m. What a light comes to was measured on
 * Windows (the values Wine's d3dx9 math test holds): a directional or cone light is scaled so
 * that a white diffuse surface facing it reflects its colour. An order outside 2 to 6 is
 * answered with success and nothing written. Coefficients given and returned in one array
 * are read before they are written, where D3DX mixes the two.
 */

const D3D_OK = 0;
const D3DERR_INVALIDCALL = 0x8876086c;
const E_OUTOFMEMORY = 0x8007000e;
const MIN_ORDER = 2;
const MAX_ORDER = 6;
const D3DRTYPE_CUBETEXTURE = 5;
const D3DLOCK_READONLY = 0x10;
/** D3DSURFACE_DESC. */
const SURFACE_DESC_BYTES = 32;

/** Y(l, m)'s factor by l * (l + 1) + m, for m of 0 and up. */
const FACTORS = Array.from({ length: MAX_ORDER }, (_, l)=>Array.from({ length: l + 1 }, (__, m)=>{
    let ratio = 1;
    for (let k = l - m + 1; k <= l + m; k++)
    {
        ratio /= k;
    }
    return Math.sqrt((2 * l + 1) / (4 * Math.PI) * ratio * (m === 0 ? 1 : 2));
}));

/**
 * The basis at a direction, which is not normalised first, as D3DXSHEvalDirection's is not.
 *
 * @param {number} order @param {readonly number[]} direction @returns {number[]}
 */
export function basisAt(order, [x, y, z]){
    const out = new Array(order * order).fill(0);
    // cos(m phi) and sin(m phi) by sin(theta)^m, and the Legendre value of l = m.
    let cos = 1;
    let sin = 0;
    let start = 1;
    for (let m = 0; m < order; m++)
    {
        let below = 0;
        let value = start;
        for (let l = m; l < order; l++)
        {
            out[l * (l + 1) + m] = FACTORS[l][m] * value * cos;
            if (m > 0)
            {
                out[l * (l + 1) - m] = FACTORS[l][m] * value * sin;
            }
            [below, value] = [value, ((2 * l + 1) * z * value - (l + m) * below) / (l + 1 - m)];
        }
        start *= -(2 * m + 1);
        [cos, sin] = [cos * x - sin * y, cos * y + sin * x];
    }
    return out;
}

/** Legendre's polynomials at t, 0 to `count` - 1. @param {number} count @param {number} t */
function legendre(count, t){
    const out = [1, t];
    for (let l = 1; l + 1 < count; l++)
    {
        out.push(((2 * l + 1) * t * out[l] - l * out[l - 1]) / (l + 1));
    }
    return out;
}

/**
 * What each band of the basis is multiplied by to be a cap of light of 1 around its axis.
 *
 * @param {number} order @param {number} angle  From the axis to the cap's edge.
 */
function capOf(order, angle){
    const p = legendre(order + 2, Math.cos(angle));
    return Array.from({ length: order }, (_, l)=>2 * Math.PI * (l === 0 ? 1 - p[1]
        : (p[l - 1] - p[l + 1]) / (2 * l + 1)));
}

/** A diffuse surface's answer to each band, a white one facing the light. */
const DIFFUSE = [1, 2 / 3, 1 / 4, 0, -1 / 24, 0];

/** A directional light's scale for the bands it is kept in. @param {number} order */
const directional = order=>{
    let sum = 0;
    for (let l = 0; l < order; l++)
    {
        sum += DIFFUSE[l] * (2 * l + 1);
    }
    return 4 * Math.PI / sum;
};

/** The products of three of the basis, integrated: i, j, k and the value, by order. */
/** @type {Map<number, { at: Uint8Array, by: Float64Array }>} */
const products = new Map();

/**
 * The integrals a product of two functions of an order is made of, worked out once: a
 * Gauss-Legendre rule in z by even steps about it is exact for three of this basis.
 *
 * @param {number} order
 */
function productsOf(order){
    const known = products.get(order);
    if (known)
    {
        return known;
    }
    const count = order * order;
    const turns = 3 * order;
    const nodes = Math.ceil(turns / 2) + 1;
    const sums = new Float64Array(count ** 3);
    for (let n = 0; n < nodes; n++)
    {
        // Newton's steps to a root of the node count's Legendre polynomial.
        let z = Math.cos(Math.PI * (n + 0.75) / (nodes + 0.5));
        let slope = 1;
        for (let step = 0; step < 20; step++)
        {
            const p = legendre(nodes + 1, z);
            slope = nodes * (z * p[nodes] - p[nodes - 1]) / (z * z - 1);
            z -= p[nodes] / slope;
        }
        const weight = 2 / ((1 - z * z) * slope * slope) * 2 * Math.PI / turns;
        const r = Math.sqrt(1 - z * z);
        for (let t = 0; t < turns; t++)
        {
            const phi = 2 * Math.PI * t / turns;
            const y = basisAt(order, [r * Math.cos(phi), r * Math.sin(phi), z]);
            for (let i = 0, at = 0; i < count; i++)
            {
                for (let j = 0; j < count; j++)
                {
                    const both = weight * y[i] * y[j];
                    for (let k = 0; k < count; k++, at++)
                    {
                        sums[at] += both * y[k];
                    }
                }
            }
        }
    }
    const kept = Array.from(sums.keys()).filter(at=>Math.abs(sums[at]) > 1e-12);
    const made = { at: Uint8Array.from(kept.flatMap(at=>[Math.floor(at / count / count),
        Math.floor(at / count) % count, at % count])),
    by: Float64Array.from(kept, at=>sums[at]) };
    products.set(order, made);
    return made;
}

/** @param {number} order @param {number[]} a @param {number[]} b */
export function multiplied(order, a, b){
    const { at, by } = productsOf(order);
    const out = new Array(order * order).fill(0);
    by.forEach((value, n)=>{
        out[at[n * 3 + 2]] += value * a[at[n * 3]] * b[at[n * 3 + 1]];
    });
    return out;
}

/**
 * Directions that tell a band's functions apart, and the inverse of the band at them: what
 * turns values there back into coefficients.
 *
 * @type {{ directions: number[][], inverse: number[][] }[]}
 */
const probes = [];
/** @param {number} l */
function probeOf(l){
    if (!probes[l])
    {
        const size = 2 * l + 1;
        // Even in height and far from even in turn: no two share a plane of symmetry.
        const directions = Array.from({ length: size }, (_, k)=>{
            const z = 1 - (2 * k + 1) / (2 * size);
            const r = Math.sqrt(1 - z * z);
            const phi = k * Math.PI * (3 - Math.sqrt(5));
            return [r * Math.cos(phi), r * Math.sin(phi), z];
        });
        probes[l] = { directions, inverse: inverted(directions.map(d=>
            basisAt(l + 1, d).slice(l * l))) };
    }
    return probes[l];
}

/** A square matrix's inverse, by elimination. @param {number[][]} rows */
function inverted(rows){
    const n = rows.length;
    const work = rows.map((row, i)=>[...row, ...Array.from({ length: n }, (_, j)=>(i === j
        ? 1 : 0))]);
    for (let c = 0; c < n; c++)
    {
        let pivot = c;
        for (let r = c + 1; r < n; r++)
        {
            pivot = Math.abs(work[r][c]) > Math.abs(work[pivot][c]) ? r : pivot;
        }
        [work[c], work[pivot]] = [work[pivot], work[c]];
        const by = work[c][c];
        work[c] = work[c].map(x=>x / by);
        for (let r = 0; r < n; r++)
        {
            const less = work[r][c];
            if (r !== c && less !== 0)
            {
                work[r] = work[r].map((x, k)=>x - less * work[c][k]);
            }
        }
    }
    return work.map(row=>row.slice(n));
}

/**
 * A function turned by a rotation: its value along a direction is the one it had along the
 * direction turned back.
 *
 * @param {number} order @param {number[]} m  A D3DXMATRIX, whose 3 x 3 is the rotation.
 * @param {number[]} from
 */
export function rotated(order, m, from){
    const out = from.slice(0, 1);
    for (let l = 1; l < order; l++)
    {
        const { directions, inverse } = probeOf(l);
        const values = directions.map(([x, y, z])=>basisAt(l + 1, [0, 1, 2].map(row=>
            m[row * 4] * x + m[row * 4 + 1] * y + m[row * 4 + 2] * z)).slice(l * l)
            .reduce((sum, v, i)=>sum + v * from[l * l + i], 0));
        out.push(...inverse.map(row=>row.reduce((sum, v, k)=>sum + v * values[k], 0)));
    }
    return out;
}

/** The same about z alone. @param {number} order @param {number} angle @param {number[]} from */
export function rotatedZ(order, angle, from){
    const out = from.slice(0, order * order);
    for (let m = 1; m < order; m++)
    {
        const [cos, sin] = [Math.cos(m * angle), Math.sin(m * angle)];
        for (let l = m; l < order; l++)
        {
            const middle = l * (l + 1);
            out[middle - m] = from[middle - m] * cos + from[middle + m] * sin;
            out[middle + m] = from[middle + m] * cos - from[middle - m] * sin;
        }
    }
    return out;
}

/** Where a cube map's texel looks, from -1 to 1 across and down its face. */
const FACES = [(/** @type {number} */ u, /** @type {number} */ v)=>[1, -v, -u],
    (/** @type {number} */ u, /** @type {number} */ v)=>[-1, -v, u],
    (/** @type {number} */ u, /** @type {number} */ v)=>[u, 1, v],
    (/** @type {number} */ u, /** @type {number} */ v)=>[u, -1, -v],
    (/** @type {number} */ u, /** @type {number} */ v)=>[u, -v, 1],
    (/** @type {number} */ u, /** @type {number} */ v)=>[-u, -v, -1]];

/**
 * @param {import('./device.js').DeviceHost & { currentThread?: () => any,
 *     divergence?: (api: string, detail: string) => void }} host
 */
export function createSphericalHarmonics(host){
    const { guest } = host;
    const { lockedRect, method } = createDeviceCalls(host);
    /** @param {number} at @param {number} count @returns {number[]} */
    const floats = (at, count)=>guest.f32s(at, count, new Array(count));
    /** @param {number} at @param {number[]} values */
    const store = (at, values)=>values.forEach((value, i)=>guest.setF32(at + i * 4, value));
    const isOrder = (/** @type {number} */ order)=>order >= MIN_ORDER && order <= MAX_ORDER;

    /**
     * One light's bands for each colour that has somewhere to go.
     *
     * @param {number[]} basis @param {number[]} bands @param {number[]} colours  FLOATs' bits.
     * @param {number[]} outs
     */
    const light = (basis, bands, colours, outs)=>{
        outs.forEach((out, c)=>{
            if (out !== 0)
            {
                const colour = bitsFloat(colours[c]);
                store(out, basis.map((y, i)=>y * bands[Math.floor(Math.sqrt(i))] * colour));
            }
        });
        return D3D_OK;
    };

    /** D3DXSHMultiply of one order. @param {number} order */
    const multiply = order=>({
        sig: `FLOAT *D3DXSHMultiply${order}(FLOAT *pOut, const FLOAT *pF, const FLOAT *pG)`,
        handler: (/** @type {number[]} */ [out, a, b])=>{
            store(out, multiplied(order, floats(a, order * order), floats(b, order * order)));
            return out;
        } });

    /**
     * D3DXSHProjectCubeMap's work: each texel of the first level weighed by the part of the
     * sphere it covers.
     *
     * @param {number} order @param {number} cube @param {number[]} outs @param {any} thread
     */
    const project = async(order, cube, outs, thread)=>{
        await null;
        const heap = /** @type {NonNullable<import('./device.js').DeviceHost['heap']>} */ (
            host.heap);
        const scratch = heap.allocate(SURFACE_DESC_BYTES + LOCKED_RECT_BYTES);
        if (scratch === 0)
        {
            return E_OUTOFMEMORY;
        }
        try
        {
            if (await method(thread, cube, TEXTURE.GetType, []) !== D3DRTYPE_CUBETEXTURE)
            {
                return D3DERR_INVALIDCALL;
            }
            const described = await method(thread, cube, TEXTURE.GetLevelDesc, [0, scratch]);
            if (described !== D3D_OK)
            {
                return described;
            }
            const [format, edge] = [guest.u32(scratch), guest.u32(scratch + 24)];
            const reader = texelReader(format);
            if (!reader)
            {
                host.divergence?.('D3DXSHProjectCubeMap', `format ${format} is not one it reads:`
                    + ' answered D3DERR_INVALIDCALL');
                return D3DERR_INVALIDCALL;
            }
            const sums = outs.map(()=>new Array(order * order).fill(0));
            let covered = 0;
            for (let face = 0; face < FACES.length; face++)
            {
                const locked = scratch + SURFACE_DESC_BYTES;
                const answer = await method(thread, cube, TEXTURE.LockRect, [face, 0, locked, 0,
                    D3DLOCK_READONLY]);
                if (answer !== D3D_OK)
                {
                    return answer;
                }
                try
                {
                    const { bits, pitch } = lockedRect(locked);
                    for (let y = 0; y < edge; y++)
                    {
                        const view = guestFields(guest, bits + y * pitch, edge * reader.bytes);
                        for (let x = 0; x < edge; x++)
                        {
                            const [u, v] = [x, y].map(i=>(2 * i + 1) / edge - 1);
                            const far = 1 / Math.sqrt(1 + u * u + v * v);
                            const weight = far * far * far;
                            covered += weight;
                            const basis = basisAt(order, FACES[face](u, v).map(d=>d * far));
                            const colour = reader.read(view, x * reader.bytes);
                            sums.forEach((sum, c)=>basis.forEach((value, i)=>{
                                sum[i] += value * weight * colour[c];
                            }));
                        }
                    }
                }
                finally
                {
                    await method(thread, cube, TEXTURE.UnlockRect, [face, 0]);
                }
            }
            outs.forEach((out, c)=>{
                if (out !== 0)
                {
                    store(out, sums[c].map(sum=>sum * 4 * Math.PI / covered));
                }
            });
            return D3D_OK;
        }
        finally
        {
            heap.free(scratch);
        }
    };

    return {
        D3DXSHEvalDirection: {
            sig: 'FLOAT *D3DXSHEvalDirection(FLOAT *pOut, UINT Order, const D3DXVECTOR3 *pDir)',
            handler: (/** @type {number[]} */ [out, order, direction])=>{
                if (isOrder(order))
                {
                    store(out, basisAt(order, floats(direction, 3)));
                }
                return out;
            },
        },
        D3DXSHRotate: {
            sig: 'FLOAT *D3DXSHRotate(FLOAT *pOut, UINT Order, const D3DXMATRIX *pMatrix, '
                + 'const FLOAT *pIn)',
            handler: (/** @type {number[]} */ [out, order, matrix, from])=>{
                // The first band is no direction's: it is given whatever the order.
                const taken = isOrder(order) ? order : 1;
                store(out, rotated(taken, floats(matrix, 16), floats(from, taken * taken)));
                return out;
            },
        },
        D3DXSHRotateZ: {
            sig: 'FLOAT *D3DXSHRotateZ(FLOAT *pOut, UINT Order, FLOAT Angle, const FLOAT *pIn)',
            handler: (/** @type {number[]} */ [out, order, angle, from])=>{
                const taken = Math.min(Math.max(order, MIN_ORDER), MAX_ORDER);
                store(out, rotatedZ(taken, bitsFloat(angle), floats(from, taken * taken)));
                return out;
            },
        },
        ...Object.fromEntries([2, 3, 4, 5, 6].map(order=>[`D3DXSHMultiply${order}`,
            multiply(order)])),
        D3DXSHEvalDirectionalLight: {
            sig: 'HRESULT D3DXSHEvalDirectionalLight(UINT Order, const D3DXVECTOR3 *pDir, '
                + 'FLOAT RIntensity, FLOAT GIntensity, FLOAT BIntensity, FLOAT *pROut, '
                + 'FLOAT *pGOut, FLOAT *pBOut)',
            handler: (/** @type {number[]} */ [order, direction, r, g, b, ...outs])=>
                (isOrder(order) ? light(basisAt(order, floats(direction, 3)),
                    new Array(order).fill(directional(order)), [r, g, b], outs) : D3D_OK),
        },
        D3DXSHEvalConeLight: {
            sig: 'HRESULT D3DXSHEvalConeLight(UINT Order, const D3DXVECTOR3 *pDir, FLOAT Radius, '
                + 'FLOAT RIntensity, FLOAT GIntensity, FLOAT BIntensity, FLOAT *pROut, '
                + 'FLOAT *pGOut, FLOAT *pBOut)',
            handler: (/** @type {number[]} */ [order, direction, radius, r, g, b, ...outs])=>{
                if (!isOrder(order))
                {
                    return D3D_OK;
                }
                const angle = bitsFloat(radius);
                // What a cone wider than a half space lights a surface by is all of it.
                const facing = angle < Math.PI / 2 ? Math.sin(angle) ** 2 : 1;
                return light(basisAt(order, floats(direction, 3)), angle <= 0
                    ? new Array(order).fill(directional(order))
                    : capOf(order, angle).map(band=>band / facing), [r, g, b], outs);
            },
        },
        D3DXSHEvalSphericalLight: {
            sig: 'HRESULT D3DXSHEvalSphericalLight(UINT Order, const D3DXVECTOR3 *pPos, '
                + 'FLOAT Radius, FLOAT RIntensity, FLOAT GIntensity, FLOAT BIntensity, '
                + 'FLOAT *pROut, FLOAT *pGOut, FLOAT *pBOut)',
            handler: (/** @type {number[]} */ [order, position, radius, r, g, b, ...outs])=>{
                if (!isOrder(order))
                {
                    return D3D_OK;
                }
                const at = floats(position, 3);
                const far = Math.hypot(...at);
                const size = Math.abs(bitsFloat(radius));
                // From inside the sphere, or on it, it fills the half space it is in.
                const angle = size >= far ? Math.PI / 2 : Math.asin(size / far);
                return light(basisAt(order, at.map(x=>(far === 0 ? 0 : x / far))),
                    capOf(order, angle), [r, g, b], outs);
            },
        },
        D3DXSHEvalHemisphereLight: {
            sig: 'HRESULT D3DXSHEvalHemisphereLight(UINT Order, const D3DXVECTOR3 *pDir, '
                + 'D3DXCOLOR Top, D3DXCOLOR Bottom, FLOAT *pROut, FLOAT *pGOut, FLOAT *pBOut)',
            handler: (/** @type {number[]} */ [order, direction, ...rest])=>{
                const count = order ** 2;
                const [, y, z, x] = basisAt(2, floats(direction, 3));
                rest.slice(8).forEach((out, c)=>{
                    if (out === 0)
                    {
                        return;
                    }
                    const [top, bottom] = [rest[c], rest[c + 4]].map(bitsFloat);
                    const slope = (top - bottom) * Math.PI;
                    const first = [(top + bottom) * 1.5 * Math.sqrt(Math.PI), slope * y, slope * z,
                        slope * x];
                    for (let i = 0; i < count; i++)
                    {
                        guest.setF32(out + i * 4, first[i] ?? 0);
                    }
                });
                return D3D_OK;
            },
        },
        D3DXSHProjectCubeMap: {
            sig: 'HRESULT D3DXSHProjectCubeMap(UINT Order, LPDIRECT3DCUBETEXTURE9 pCubeMap, '
                + 'FLOAT *pROut, FLOAT *pGOut, FLOAT *pBOut)',
            handler: (/** @type {number[]} */ [order, cube, ...outs])=>(!isOrder(order)
                || cube === 0 || outs[0] === 0 || !host.callGuest || !host.heap
                ? D3DERR_INVALIDCALL : project(order, cube, outs, host.currentThread?.())),
        },
    };
}
