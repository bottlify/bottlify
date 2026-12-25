/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { writeRecords } from '../../../system/records.js';
import { guestFields } from '../../../system/port.js';
import { DEVICE, INDEX_BUFFER, UNKNOWN_ADDREF, UNKNOWN_RELEASE, createDeviceCalls }
    from './device.js';
import { withMeshWork } from './mesh-work.js';
import { adjacencyErrors } from './mesh-topology.js';
import { wholeAddress } from '../common/pointers.js';

/**
 * D3DX's geometry over vertex data: the bounds of a run of positions, and
 * what D3DX does to a mesh -- its normals computed, a subset of it made one
 * triangle strip, its indices and adjacency checked (D3DXValidMesh), and
 * D3DXCleanMesh, which finds nothing to clean in a mesh that checks out and
 * so answers with that mesh, as the documentation says it does then.
 *
 * Positions are D3DXVECTOR3, three floats at the start of each vertex, the
 * vertices `stride` bytes apart. The bounds' arithmetic is single precision,
 * rounded after every operation, as D3DX does it in float.
 *
 * This library makes no mesh of its own, so a mesh is one the program holds
 * -- its own implementation of ID3DXBaseMesh -- and is reached only through
 * its vtable, the way D3DX reaches any mesh: the declaration, the counts and
 * options, the locked vertex and index buffers, the attribute table, and the
 * point representatives it derives from an adjacency.
 */

const D3D_OK = 0;
const D3DERR_INVALIDCALL = 0x8876086c;
const D3DXERR_INVALIDMESH = 0x88760b55;
const E_NOTIMPL = 0x80004001;
const E_OUTOFMEMORY = 0x8007000e;

/** ID3DXBaseMesh's slots, after IUnknown's three, in d3dx9mesh.h's order. */
const MESH = Object.freeze({ GetNumFaces: 4, GetNumVertices: 5, GetDeclaration: 7,
    GetNumBytesPerVertex: 8, GetOptions: 9, GetDevice: 10, LockVertexBuffer: 15,
    UnlockVertexBuffer: 16, LockIndexBuffer: 17, UnlockIndexBuffer: 18, GetAttributeTable: 19,
    ConvertAdjacencyToPointReps: 21 });

/** MAX_FVF_DECL_SIZE elements of D3DVERTEXELEMENT9, eight bytes each. */
const DECLARATION_BYTES = 65 * 8;
const D3DDECLTYPE_FLOAT3 = 2;
const D3DDECLTYPE_FLOAT4 = 3;
const D3DDECLTYPE_UNUSED = 17;
const D3DDECLUSAGE_POSITION = 0;
const D3DDECLUSAGE_NORMAL = 3;
const D3DLOCK_READONLY = 0x10;
const D3DXMESH_32BIT = 0x1;
const D3DFMT_INDEX16 = 101;
const D3DFMT_INDEX32 = 102;

/**
 * The index buffer's usage and pool from D3DXMESH options: each IB_ option
 * as the D3DUSAGE it stands for, and where it is kept.
 *
 * @param {number} options
 */
export function indexBufferOf(options){
    /** @type {[number, number][]} */
    const usages = [[0x2, 0x20], [0x4, 0x40], [0x8, 0x80], [0x4000, 0x100], [0x400, 0x8],
        [0x800, 0x200], [0x10000, 0x10]];
    const usage = usages.reduce((sum, [option, use])=>(options & option ? sum | use : sum), 0);
    const pool = options & 0x100 ? 2 : options & 0x200 ? 1 : 0;
    return { usage, pool, format: options & D3DXMESH_32BIT ? D3DFMT_INDEX32 : D3DFMT_INDEX16 };
}

/**
 * One triangle strip that draws these triangles, each with its own winding:
 * every triangle after the first joined by repeating the last index and its
 * own first, so the joins are triangles with no area, and its first index
 * put at an even place in the strip, where a strip keeps a triangle's
 * winding as listed. It is not the shortest strip; D3DX's own looks for
 * shared edges and is shorter.
 *
 * @param {(number[] | Uint16Array | Uint32Array)[]} faces
 * @returns {number[]}
 */
export function singleStrip(faces){
    const strip = new Array(stripLength(faces.length));
    let index = 0;
    const fill = stripWriter(()=>faces[Math.floor(index / 3)][index++ % 3]);
    fill(strip);
    return strip;
}

/** @param {number} faces */
const stripLength = faces=>faces === 0 ? 0 : faces * 6 - 3;

/**
 * Alternate each triangle with a degenerate triple [last, next, next].
 * A chunk may end after either triple. Only the boundary index carries over.
 * @param {() => number} next
 */
function stripWriter(next){
    let join = false;
    let last = 0;
    let first = 0;
    let started = false;
    /** @param {number[] | Uint16Array | Uint32Array} out */
    return out=>{
        for (let at = 0; at < out.length; at += 3)
        {
            if (join)
            {
                first = next();
                out[at] = last;
                out[at + 1] = first;
                out[at + 2] = first;
            }
            else
            {
                out[at] = started ? first : next();
                out[at + 1] = next();
                last = next();
                out[at + 2] = last;
                started = true;
            }
            join = !join;
        }
    };
}

/**
 * Each vertex's normal: the normals of the faces around it, each weighted by
 * the face's angle at it, summed over every vertex with the same point
 * representative, and made unit length. A face with no area adds nothing; a
 * vertex no face reaches is left zero.
 *
 * @param {number[][]} positions @param {ArrayLike<number>} indices  Three a face.
 * @param {number[]} reps  Each vertex's representative.
 * @returns {number[][]}
 */
export function vertexNormals(positions, indices, reps){
    /** @type {number[][]} */
    const normals = [];
    computeVertexNormals(positions.length, indices, vertex=>reps[vertex],
        (vertex, point)=>{
            const source = positions[vertex];
            point[0] = source[0];
            point[1] = source[1];
            point[2] = source[2];
        }, (_, x, y, z)=>normals.push([x, y, z]));
    return normals;
}

/**
 * Accumulate before the first write, even if the vertex fields overlap.
 * @param {number} vertices @param {ArrayLike<number>} indices
 * @param {(vertex: number) => number} representative
 * @param {(vertex: number, point: number[]) => void} read
 * @param {(vertex: number, x: number, y: number, z: number) => void} write
 * @param {Float64Array} [sums]
 */
function computeVertexNormals(vertices, indices, representative, read, write,
    sums = new Float64Array(vertices * 3))
{
    const points = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    const a = [0, 0, 0];
    const b = [0, 0, 0];
    /** @param {number[]} out @param {number[]} point @param {number[]} origin */
    const minus = (out, point, origin)=>{
        out[0] = point[0] - origin[0];
        out[1] = point[1] - origin[1];
        out[2] = point[2] - origin[2];
    };
    for (let face = 0; face + 2 < indices.length; face += 3)
    {
        for (let k = 0; k < 3; k++)
        {
            const vertex = indices[face + k];
            if (vertex >= vertices)
            {
                throw new RangeError('Vertex outside the mesh');
            }
            read(vertex, points[k]);
        }
        minus(a, points[1], points[0]);
        minus(b, points[2], points[0]);
        const x = a[1] * b[2] - a[2] * b[1];
        const y = a[2] * b[0] - a[0] * b[2];
        const z = a[0] * b[1] - a[1] * b[0];
        const length = Math.hypot(x, y, z);
        if (length === 0)
        {
            continue;
        }
        for (let k = 0; k < 3; k++)
        {
            minus(a, points[(k + 1) % 3], points[k]);
            minus(b, points[(k + 2) % 3], points[k]);
            const u = Math.hypot(a[0], a[1], a[2]);
            const v = Math.hypot(b[0], b[1], b[2]);
            if (u === 0 || v === 0)
            {
                continue;
            }
            const dot = a[0] / u * (b[0] / v) + a[1] / u * (b[1] / v) + a[2] / u * (b[2] / v);
            const angle = Math.acos(Math.min(1, Math.max(-1, dot)));
            const at = representative(indices[face + k]) * 3;
            sums[at] += x / length * angle;
            sums[at + 1] += y / length * angle;
            sums[at + 2] += z / length * angle;
        }
    }
    for (let vertex = 0; vertex < vertices; vertex++)
    {
        const at = representative(vertex) * 3;
        const x = sums[at];
        const y = sums[at + 1];
        const z = sums[at + 2];
        const length = Math.hypot(x, y, z);
        if (length === 0)
        {
            write(vertex, 0, 0, 0);
        }
        else
        {
            write(vertex, x / length, y / length, z / length);
        }
    }
}

/**
 * @typedef {Object} MeshHost
 * @property {import('../common/guest.js').Guest} guest  the guest's memory at the process's width
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {{ allocate: (bytes: number) => number, free: (address: number) => any }} [heap]
 * @property {(call: { entry: number, args: number[], thread?: any }) => Promise<number>}
 *     [callGuest]
 * @property {() => any} [currentThread]
 */

/**
 * @param {MeshHost} host
 * @param {{ giveBuffer: (out: number, bytes: Uint8Array) => number }} [buffers]
 *     Where D3DXValidMesh and D3DXCleanMesh put their messages; without it they
 *     give none.
 */
export function createMeshFunctions(host, buffers){
    const f = Math.fround;
    /** @param {number} at @returns {[number, number, number]} */
    const position = at=>{
        return [guest.f32(at), guest.f32(at + 4), guest.f32(at + 8)];
    };
    const { method } = createDeviceCalls(host);
    const { guest } = host;

    /**
     * Scratch memory for a call's out-values, given back however the work ends.
     *
     * @template T
     * @param {number} bytes
     * @param {(at: number, storage: import('./mesh-work.js').MeshWork) => Promise<T>} work
     * @returns {Promise<T | number>}
     */
    const withScratch = async(bytes, work)=>{
        const heap = /** @type {NonNullable<MeshHost['heap']>} */ (host.heap);
        const at = heap.allocate(bytes);
        if (at === 0)
        {
            return E_OUTOFMEMORY;
        }
        try
        {
            return await withMeshWork(guest, storage=>work(at, storage));
        }
        finally
        {
            heap.free(at);
        }
    };

    /**
     * Only synchronous reads may use the locked address.
     * @template T
     * @param {number} mesh @param {any} thread @param {number} at
     * @param {(base: number, wide: boolean) => T} read
     * @returns {Promise<T | number>}
     */
    const withIndexBuffer = async(mesh, thread, at, read)=>{
        const options = await method(thread, mesh, MESH.GetOptions, []);
        guest.setPtr(at, 0);
        const locked = await method(thread, mesh, MESH.LockIndexBuffer, [D3DLOCK_READONLY, at]);
        if (locked !== D3D_OK)
        {
            return locked;
        }
        try
        {
            return read(guest.ptr(at), (options & D3DXMESH_32BIT) !== 0);
        }
        finally
        {
            await method(thread, mesh, MESH.UnlockIndexBuffer, []);
        }
    };

    /**
     * These indices have to survive subsequent device calls.
     * @param {number} mesh @param {any} thread @param {number} at
     * @param {import('./mesh-work.js').MeshWork} storage
     */
    const indicesOf = async(mesh, thread, at, storage)=>{
        const faces = await method(thread, mesh, MESH.GetNumFaces, []);
        return withIndexBuffer(mesh, thread, at, (base, wide)=>storage.indices(faces * 3, wide,
            base));
    };

    /**
     * D3DXComputeNormals's work, once its handler has returned.
     *
     * @param {number} mesh @param {number} adjacency @param {any} thread
     * @returns {Promise<number>}
     */
    const computeNormals = async(mesh, adjacency, thread)=>{
        await null;
        const vertices = await method(thread, mesh, MESH.GetNumVertices, []);
        // The declaration, an out pointer the locks answer in, the point representatives.
        const size = DECLARATION_BYTES + 8 + (adjacency ? vertices * 4 : 0);
        const answer = await withScratch(size, async(at, storage)=>{
            const declared = await method(thread, mesh, MESH.GetDeclaration, [at]);
            if (declared !== D3D_OK)
            {
                return declared;
            }
            /** @type {Map<number, { offset: number, type: number }>} */
            const elements = new Map();
            for (let i = 0; i < 65; i++)
            {
                const row = guestFields(guest, at + i * 8, 8);
                const stream = row.getUint16(0, true);
                const type = row.getUint8(4);
                if (type === D3DDECLTYPE_UNUSED || stream === 0xff)
                {
                    break;
                }
                // Stream 0, usage index 0: the position and normal D3DX reads.
                const usage = row.getUint8(6);
                if (stream === 0 && row.getUint8(7) === 0 && !elements.has(usage))
                {
                    elements.set(usage, { offset: row.getUint16(2, true), type });
                }
            }
            const where = elements.get(D3DDECLUSAGE_POSITION);
            const normal = elements.get(D3DDECLUSAGE_NORMAL);
            if (!where || !normal || (where.type !== D3DDECLTYPE_FLOAT3
                && where.type !== D3DDECLTYPE_FLOAT4))
            {
                return D3DERR_INVALIDCALL;
            }
            if (normal.type !== D3DDECLTYPE_FLOAT3)
            {
                host.divergence?.('D3DXComputeNormals', `a normal of declaration type ${
                    normal.type}: answered E_NOTIMPL`);
                return E_NOTIMPL;
            }
            const out = at + DECLARATION_BYTES;
            const repsAt = out + 8;
            const indices = await indicesOf(mesh, thread, out, storage);
            if (typeof indices === 'number')
            {
                return indices;
            }
            if (adjacency !== 0)
            {
                const converted = await method(thread, mesh, MESH.ConvertAdjacencyToPointReps,
                    [adjacency, repsAt]);
                if (converted !== D3D_OK)
                {
                    return converted;
                }
            }
            const sums = storage.bytes(vertices * 3 * 8);
            const stride = await method(thread, mesh, MESH.GetNumBytesPerVertex, []);
            guest.setPtr(out, 0);
            const locked = await method(thread, mesh, MESH.LockVertexBuffer, [0, out]);
            if (locked !== D3D_OK)
            {
                return locked;
            }
            let unlocked;
            try
            {
                const data = guest.ptr(out);
                const view = guestFields(guest, data + where.offset,
                    vertices ? (vertices - 1) * stride + 12 : 0);
                const table = adjacency ? guestFields(guest, repsAt, vertices * 4) : null;
                computeVertexNormals(vertices, indices, i=>{
                    const rep = table ? table.getUint32(i * 4, true) : i;
                    return rep < vertices ? rep : i;
                }, (i, point)=>{
                    point[0] = view.getFloat32(i * stride, true);
                    point[1] = view.getFloat32(i * stride + 4, true);
                    point[2] = view.getFloat32(i * stride + 8, true);
                }, (i, x, y, z)=>{
                    const dest = data + i * stride + normal.offset;
                    guest.setF32(dest, x);
                    guest.setF32(dest + 4, y);
                    guest.setF32(dest + 8, z);
                }, new Float64Array(sums.buffer, sums.byteOffset, vertices * 3).fill(0));
            }
            finally
            {
                unlocked = await method(thread, mesh, MESH.UnlockVertexBuffer, []);
            }
            return unlocked;
        });
        return answer;
    };

    /**
     * D3DXConvertMeshSubsetToSingleStrip's work, once its handler has returned.
     *
     * @param {number} mesh @param {number} attribute @param {number} options
     * @param {number} out @param {number} countOut @param {any} thread
     * @returns {Promise<number>}
     */
    const convertSubset = async(mesh, attribute, options, out, countOut, thread)=>{
        await null;
        const api = 'D3DXConvertMeshSubsetToSingleStrip';
        // Two slots of a pointer's room: what a call answers through.
        return withScratch(16, async(at, storage)=>{
            guest.set32(at, 0);
            const sized = await method(thread, mesh, MESH.GetAttributeTable, [0, at]);
            if (sized !== D3D_OK)
            {
                return sized;
            }
            const ranges = guest.u32(at);
            if (ranges === 0)
            {
                // The faces' attributes are then only in an ID3DXMesh's attribute
                // buffer, which a base mesh does not have.
                host.divergence?.(api, 'a mesh with no attribute table: answered E_NOTIMPL');
                return E_NOTIMPL;
            }
            // Keep only the selected spans through the device calls.
            /** @type {number[]} */
            const spans = [];
            let faces = 0;
            const read = await withScratch(ranges * 20, async rows=>{
                const result = await method(thread, mesh, MESH.GetAttributeTable, [rows, at]);
                if (result === D3D_OK)
                {
                    for (let row = rows; row < rows + ranges * 20; row += 20)
                    {
                        if (guest.u32(row) === attribute)
                        {
                            const start = guest.u32(row + 4);
                            const count = guest.u32(row + 8);
                            if (count)
                            {
                                spans.push(start * 3, (start + count) * 3);
                                faces += count;
                            }
                        }
                    }
                }
                return result;
            });
            if (read !== D3D_OK)
            {
                return read;
            }
            const indices = await indicesOf(mesh, thread, at, storage);
            if (typeof indices === 'number')
            {
                return indices;
            }
            const { usage, pool, format } = indexBufferOf(options);
            const length = stripLength(faces);
            if (!length)
            {
                return D3DERR_INVALIDCALL;
            }
            if (format === D3DFMT_INDEX16 && indices instanceof Uint32Array)
            {
                for (let i = 0; i < spans.length; i += 2)
                {
                    for (let j = spans[i]; j < spans[i + 1]; j++)
                    {
                        if (indices[j] > 0xffff)
                        {
                            return D3DERR_INVALIDCALL;
                        }
                    }
                }
            }
            guest.fill(at, 0, 16);
            const got = await method(thread, mesh, MESH.GetDevice, [at]);
            if (got !== D3D_OK)
            {
                return got;
            }
            const device = guest.ptr(at);
            const width = format === D3DFMT_INDEX32 ? 4 : 2;
            const made = await method(thread, device, DEVICE.CreateIndexBuffer, [length
                * width, usage, format, pool, at + 8, 0]);
            await method(thread, device, UNKNOWN_RELEASE, []);
            if (made !== D3D_OK)
            {
                return made;
            }
            const buffer = guest.ptr(at + 8);
            const locked = await method(thread, buffer, INDEX_BUFFER.Lock, [0, 0, at, 0]);
            if (locked !== D3D_OK)
            {
                await method(thread, buffer, UNKNOWN_RELEASE, []);
                return locked;
            }
            try
            {
                let span = 0;
                let cursor = spans[0];
                const fill = stripWriter(()=>{
                    if (cursor === spans[span + 1])
                    {
                        span += 2;
                        cursor = spans[span];
                    }
                    return indices[cursor++];
                });
                writeRecords(guest, guest.ptr(at), length * width, bytes=>{
                    fill(width === 4
                        ? new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4)
                        : new Uint16Array(bytes.buffer, bytes.byteOffset, bytes.length / 2));
                }, 3 * width);
            }
            catch (e){
                await method(thread, buffer, INDEX_BUFFER.Unlock, []);
                await method(thread, buffer, UNKNOWN_RELEASE, []);
                throw e;
            }
            await method(thread, buffer, INDEX_BUFFER.Unlock, []);
            guest.setPtr(out, buffer);
            if (countOut !== 0)
            {
                guest.set32(countOut, length);
            }
            return D3D_OK;
        });
    };

    /**
     * What is wrong with a mesh and its adjacency, a line each: an index past
     * its vertices, and an adjacency that names no face, the face itself, or
     * a face that does not name it back.
     *
     * @param {number} mesh @param {number} adjacency @param {any} thread
     * @returns {Promise<string[] | number>}
     */
    const meshErrors = async(mesh, adjacency, thread)=>{
        const faces = await method(thread, mesh, MESH.GetNumFaces, []);
        const vertices = await method(thread, mesh, MESH.GetNumVertices, []);
        // Keep only invalid corners. No formatting, callbacks or writes while
        // the program's index buffer is locked.
        /** @type {number[]} */
        const invalid = [];
        const status = await withScratch(guest.pointerSize, at=>
            withIndexBuffer(mesh, thread, at, (base, wide)=>{
                const view = guestFields(guest, base, faces * 3 * (wide ? 4 : 2));
                for (let i = 0; i < faces * 3; i++)
                {
                    const index = wide ? view.getUint32(i * 4, true) : view.getUint16(i * 2, true);
                    if (index >= vertices)
                    {
                        invalid.push(Math.floor(i / 3), index);
                    }
                }
                return D3D_OK;
            }));
        if (status !== D3D_OK)
        {
            return status;
        }
        /** @type {string[]} */
        const errors = [];
        for (let i = 0; i < invalid.length; i += 2)
        {
            errors.push(`face ${invalid[i]} uses vertex ${invalid[i + 1]}, past the mesh's `
                + `${vertices}`);
        }
        return adjacencyErrors(guestFields(guest, adjacency, faces * 12), faces, errors);
    };

    /**
     * The messages, a line each, in a buffer where one is asked for.
     *
     * @param {number} out @param {string[]} errors
     */
    const tell = (out, errors)=>{
        if (out !== 0 && errors.length > 0 && buffers)
        {
            const bytes = new Uint8Array(errors.reduce((n, line)=>n + line.length + 1, 1));
            let at = 0;
            for (const line of errors)
            {
                for (let i = 0; i < line.length; i++)
                {
                    bytes[at++] = line.charCodeAt(i);
                }
                bytes[at++] = 10;
            }
            buffers.giveBuffer(out, bytes);
        }
    };

    return {
        /**
         * D3DXERR_INVALIDMESH, and what is wrong as text, for a mesh meshErrors
         * finds fault with. The bowties and back-to-back faces D3DX also
         * reports are not looked for.
         */
        D3DXValidMesh: {
            sig: 'HRESULT D3DXValidMesh(LPD3DXMESH pMeshIn, const DWORD *pAdjacency, '
                + 'LPD3DXBUFFER *ppErrorsAndWarnings)',
            /** @param {number[]} args */
            handler: ([mesh, adjacency, out])=>{
                if (wholeAddress(out) !== 0)
                {
                    guest.setPtr(out, 0);
                }
                if (wholeAddress(mesh) === 0 || wholeAddress(adjacency) === 0 || !host.callGuest
                    || !host.heap)
                {
                    return D3DERR_INVALIDCALL;
                }
                const thread = host.currentThread?.();
                return Promise.resolve().then(()=>meshErrors(wholeAddress(mesh), adjacency, thread))
                    .then(errors=>{
                        if (typeof errors === 'number')
                        {
                            return errors;
                        }
                        tell(wholeAddress(out), errors);
                        return errors.length > 0 ? D3DXERR_INVALIDMESH : D3D_OK;
                    });
            },
        },

        /**
         * A mesh D3DXValidMesh passes is answered as itself, a reference added,
         * its adjacency copied out; one it fails, as it fails it. Neither
         * bowties nor back-to-back faces are looked for, so none is split.
         */
        D3DXCleanMesh: {
            sig: 'HRESULT D3DXCleanMesh(D3DXCLEANTYPE CleanType, LPD3DXMESH pMeshIn, '
                + 'const DWORD *pAdjacencyIn, LPD3DXMESH *ppMeshOut, DWORD *pAdjacencyOut, '
                + 'LPD3DXBUFFER *ppErrorsAndWarnings)',
            /** @param {number[]} args */
            handler: ([, mesh, adjacency, meshOut, adjacencyOut, out])=>{
                for (const at of [meshOut, out])
                {
                    if (at !== 0)
                    {
                        guest.setPtr(at, 0);
                    }
                }
                if (wholeAddress(mesh) === 0 || wholeAddress(adjacency) === 0
                    || wholeAddress(meshOut) === 0
                    || !host.callGuest || !host.heap)
                {
                    return D3DERR_INVALIDCALL;
                }
                const thread = host.currentThread?.();
                return Promise.resolve().then(()=>meshErrors(wholeAddress(mesh), adjacency, thread))
                    .then(async errors=>{
                        if (typeof errors === 'number')
                        {
                            return errors;
                        }
                        tell(wholeAddress(out), errors);
                        if (errors.length > 0)
                        {
                            return D3DXERR_INVALIDMESH;
                        }
                        const faces = await method(thread, mesh, MESH.GetNumFaces, []);
                        if (wholeAddress(adjacencyOut) !== 0)
                        {
                            guest.copy(adjacencyOut, adjacency, faces * 12);
                        }
                        await method(thread, mesh, UNKNOWN_ADDREF, []);
                        guest.setPtr(meshOut, mesh);
                        return D3D_OK;
                    });
            },
        },

        /**
         * The faces the mesh's attribute table gives the attribute, as one strip
         * (singleStrip) in a new index buffer on the mesh's device, made as the
         * IB_ options and 32BIT ask. A subset with no faces, or indices too big
         * for 16 bits, answers D3DERR_INVALIDCALL.
         */
        D3DXConvertMeshSubsetToSingleStrip: {
            sig: 'HRESULT D3DXConvertMeshSubsetToSingleStrip(LPD3DXBASEMESH MeshIn, '
                + 'DWORD AttribId, DWORD IBOptions, LPDIRECT3DINDEXBUFFER9 *ppIndexBuffer, '
                + 'DWORD *pNumIndices)',
            /** @param {number[]} args */
            handler: ([mesh, attribute, options, out, countOut])=>{
                if (wholeAddress(out) !== 0)
                {
                    guest.setPtr(out, 0);
                }
                if (wholeAddress(mesh) === 0 || wholeAddress(out) === 0 || !host.callGuest
                    || !host.heap)
                {
                    return D3DERR_INVALIDCALL;
                }
                return convertSubset(wholeAddress(mesh), attribute >>> 0, options >>> 0,
                    wholeAddress(out),
                    wholeAddress(countOut), host.currentThread?.());
            },
        },

        /**
         * The normal of every vertex of the mesh (vertexNormals), written into
         * the vertices in place. The mesh's declaration must have a position
         * and a normal, both of three floats; with an adjacency, vertices the
         * mesh says are one point share one normal.
         */
        D3DXComputeNormals: {
            sig: 'HRESULT D3DXComputeNormals(LPD3DXBASEMESH pMesh, const DWORD *pAdjacency)',
            /** @param {number[]} args */
            handler: ([mesh, adjacency])=>{
                if (wholeAddress(mesh) === 0 || !host.callGuest || !host.heap)
                {
                    return D3DERR_INVALIDCALL;
                }
                return computeNormals(wholeAddress(mesh), wholeAddress(adjacency),
                    host.currentThread?.());
            },
        },

        /**
         * The first position starts both corners, so no vertices at all still
         * reads one: the documentation gives no other answer for an empty run.
         */
        D3DXComputeBoundingBox: {
            sig: 'HRESULT D3DXComputeBoundingBox(const D3DXVECTOR3 *pFirstPosition, '
                + 'DWORD NumVertices, DWORD dwStride, D3DXVECTOR3 *pMin, D3DXVECTOR3 *pMax)',
            /** @param {number[]} args */
            handler: ([first, count, stride, minOut, maxOut])=>{
                if (wholeAddress(first) === 0 || wholeAddress(minOut) === 0
                    || wholeAddress(maxOut) === 0)
                {
                    return D3DERR_INVALIDCALL;
                }
                const low = position(first);
                const high = low.slice();
                for (let i = 1; i < (count >>> 0); i++)
                {
                    const p = position(wholeAddress(first) + i * (stride >>> 0));
                    for (let k = 0; k < 3; k++)
                    {
                        low[k] = Math.min(low[k], p[k]);
                        high[k] = Math.max(high[k], p[k]);
                    }
                }
                low.forEach((value, i)=>guest.setF32(minOut + i * 4, value));
                high.forEach((value, i)=>guest.setF32(maxOut + i * 4, value));
                return D3D_OK;
            },
        },

        /**
         * The centre is the mean of the positions, not the smallest enclosing
         * sphere's; the radius is the farthest position from it.
         */
        D3DXComputeBoundingSphere: {
            sig: 'HRESULT D3DXComputeBoundingSphere(const D3DXVECTOR3 *pFirstPosition, '
                + 'DWORD NumVertices, DWORD dwStride, D3DXVECTOR3 *pCenter, FLOAT *pRadius)',
            /** @param {number[]} args */
            handler: ([first, count, stride, centerOut, radiusOut])=>{
                if (wholeAddress(first) === 0 || wholeAddress(centerOut) === 0
                    || wholeAddress(radiusOut) === 0)
                {
                    return D3DERR_INVALIDCALL;
                }
                const n = count >>> 0;
                /** @param {number} i */
                const at = i=>wholeAddress(first) + i * (stride >>> 0);
                const sum = [0, 0, 0];
                for (let i = 0; i < n; i++)
                {
                    const p = position(at(i));
                    for (let k = 0; k < 3; k++)
                    {
                        sum[k] = f(sum[k] + p[k]);
                    }
                }
                const center = sum.map(s=>f(s / n));
                let radius = 0;
                for (let i = 0; i < n; i++)
                {
                    const [dx, dy, dz] = position(at(i)).map((v, k)=>f(v - center[k]));
                    radius = Math.max(radius, f(Math.sqrt(f(f(f(dx * dx) + f(dy * dy))
                        + f(dz * dz)))));
                }
                center.forEach((value, i)=>guest.setF32(centerOut + i * 4, value));
                guest.setF32(radiusOut, radius);
                return D3D_OK;
            },
        },
    };
}
