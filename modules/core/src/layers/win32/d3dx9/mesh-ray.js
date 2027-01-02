/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { guestFields } from '../../../system/port.js';
import { DECLTYPE, DECLUSAGE } from './fvf.js';
import { D3DXIntersectTri } from './inguest-vector.js';
import { MESH, createMeshAccess } from './mesh-access.js';

/**
 * Where a ray meets a mesh: D3DXIntersectTri over each of its faces, the nearest answered
 * and, where asked for, every one in an ID3DXBuffer of D3DXINTERSECTINFO.
 */

const D3D_OK = 0;
const D3DERR_INVALIDCALL = 0x8876086c;
const D3DLOCK_READONLY = 0x10;
/** D3DXINTERSECTINFO: FaceIndex, U, V, Dist. */
const INFO_BYTES = 16;

/** @typedef {{ face: number, place: Float32Array }} Hit  The place: u, v and the distance. */

/**
 * D3DXIntersectTri's arithmetic over numbers: the corners, the ray's start and its direction,
 * three floats each, and after them the three it writes.
 */
function triangleTest(){
    const room = new Float32Array(18);
    /** @type {any} */
    const floats = { f32: (/** @type {number} */ at)=>room[at / 4],
        setF32: (/** @type {number} */ at, /** @type {number} */ value)=>{
            room[at / 4] = value;
        } };
    return { room, meets: ()=>D3DXIntersectTri(floats, 0, 12, 24, 36, 48, 60, 64, 68) !== 0 };
}

/**
 * @param {import('./mesh-access.js').MeshHost} host
 * @param {{ giveBuffer: (out: number, bytes: Uint8Array) => number }} buffers
 */
export function createMeshRays(host, { giveBuffer }){
    const { guest } = host;
    const { method, withScratch, withIndexBuffer, withVertexBuffer, elementsOf, rangesOf }
        = createMeshAccess(host);

    /**
     * The faces of a run the ray meets, in their order.
     *
     * @param {number} mesh @param {Float32Array} ray @param {any} thread
     * @param {{ faceStart: number, faceCount: number }} [run]  The whole mesh without one.
     * @returns {Promise<Hit[] | number>}
     */
    const hitsOf = async(mesh, ray, thread, run)=>{
        const elements = await elementsOf(mesh, thread);
        if (typeof elements === 'number')
        {
            return elements;
        }
        const where = elements.find(e=>e.stream === 0 && e.usage === DECLUSAGE.POSITION
            && e.usageIndex === 0);
        if (where?.type !== DECLTYPE.FLOAT3)
        {
            return D3DERR_INVALIDCALL;
        }
        const faces = await method(thread, mesh, MESH.GetNumFaces, []);
        const vertices = await method(thread, mesh, MESH.GetNumVertices, []);
        const stride = await method(thread, mesh, MESH.GetNumBytesPerVertex, []);
        const first = run?.faceStart ?? 0;
        const end = Math.min(faces, first + (run?.faceCount ?? faces));
        const { room, meets } = triangleTest();
        room.set(ray, 9);
        return withScratch(16, at=>withVertexBuffer(mesh, thread, at, D3DLOCK_READONLY, data=>
            withIndexBuffer(mesh, thread, at + 8, (base, wide)=>{
                const points = guestFields(guest, data, vertices * stride);
                const indices = guestFields(guest, base, faces * 3 * (wide ? 4 : 2));
                /** @type {Hit[]} */
                const hits = [];
                for (let face = first; face < end; face++)
                {
                    for (let corner = 0; corner < 3; corner++)
                    {
                        const i = face * 3 + corner;
                        const vertex = wide ? indices.getUint32(i * 4, true)
                            : indices.getUint16(i * 2, true);
                        if (vertex >= vertices)
                        {
                            return D3DERR_INVALIDCALL;
                        }
                        const from = vertex * stride + where.offset;
                        for (let axis = 0; axis < 3; axis++)
                        {
                            room[corner * 3 + axis] = points.getFloat32(from + axis * 4, true);
                        }
                    }
                    if (meets())
                    {
                        hits.push({ face, place: room.slice(15) });
                    }
                }
                return hits;
            })));
    };

    /**
     * What was found, in the places the program gave.
     *
     * @param {Hit[]} hits @param {number[]} outs
     */
    const answer = (hits, [hitOut, faceOut, uOut, vOut, distanceOut, allOut, countOut])=>{
        if (allOut !== 0 && hits.length > 0)
        {
            const bytes = new Uint8Array(hits.length * INFO_BYTES);
            const view = new DataView(bytes.buffer);
            hits.forEach(({ face, place }, i)=>{
                view.setUint32(i * INFO_BYTES, face, true);
                place.forEach((value, k)=>view.setFloat32(i * INFO_BYTES + 4 + k * 4, value, true));
            });
            const given = giveBuffer(allOut, bytes);
            if (given !== D3D_OK)
            {
                return given;
            }
        }
        if (countOut !== 0)
        {
            guest.set32(countOut, hits.length);
        }
        if (hits.length > 0)
        {
            const { face, place } = hits.reduce((near, hit)=>(hit.place[2] < near.place[2]
                ? hit : near));
            guest.set32(hitOut, 1);
            if (faceOut !== 0)
            {
                guest.set32(faceOut, face);
            }
            [uOut, vOut, distanceOut].forEach((out, k)=>{
                if (out !== 0)
                {
                    guest.setF32(out, place[k]);
                }
            });
        }
        return D3D_OK;
    };

    /**
     * @param {number[]} args  The mesh, the ray's start and direction, and the outs.
     * @param {number} [attribute]  The subset asked for.
     */
    const intersect = ([mesh, from, direction, ...outs], attribute)=>{
        const [hitOut, , , , , allOut] = outs;
        if (mesh === 0 || from === 0 || direction === 0 || hitOut === 0 || !host.callGuest
            || !host.heap)
        {
            return D3DERR_INVALIDCALL;
        }
        const ray = Float32Array.from({ length: 6 }, (_, i)=>
            guest.f32(i < 3 ? from + i * 4 : direction + (i - 3) * 4));
        const thread = host.currentThread?.();
        guest.set32(hitOut, 0);
        if (allOut !== 0)
        {
            guest.setPtr(allOut, 0);
        }
        return (async()=>{
            await null;
            let run;
            if (attribute !== undefined)
            {
                const ranges = await rangesOf(mesh, thread);
                if (typeof ranges === 'number' || ranges.length === 0)
                {
                    return typeof ranges === 'number' ? ranges : D3DERR_INVALIDCALL;
                }
                run = ranges.find(range=>range.attribute === attribute);
                if (!run)
                {
                    return D3D_OK;
                }
            }
            const hits = await hitsOf(mesh, ray, thread, run);
            return typeof hits === 'number' ? hits : answer(hits, outs);
        })();
    };

    return {
        D3DXIntersect: {
            sig: 'HRESULT D3DXIntersect(LPD3DXBASEMESH pMesh, const D3DXVECTOR3 *pRayPos, '
                + 'const D3DXVECTOR3 *pRayDir, BOOL *pHit, DWORD *pFaceIndex, FLOAT *pU, '
                + 'FLOAT *pV, FLOAT *pDist, LPD3DXBUFFER *ppAllHits, DWORD *pCountOfHits)',
            handler: (/** @type {number[]} */ args)=>intersect(args),
        },
        /** One range of the attribute table: the first with this attribute. */
        D3DXIntersectSubset: {
            sig: 'HRESULT D3DXIntersectSubset(LPD3DXBASEMESH pMesh, DWORD AttribId, '
                + 'const D3DXVECTOR3 *pRayPos, const D3DXVECTOR3 *pRayDir, BOOL *pHit, '
                + 'DWORD *pFaceIndex, FLOAT *pU, FLOAT *pV, FLOAT *pDist, '
                + 'LPD3DXBUFFER *ppAllHits, DWORD *pCountOfHits)',
            handler: (/** @type {number[]} */ [mesh, attribute, ...rest])=>
                intersect([mesh, ...rest], attribute),
        },
    };
}
