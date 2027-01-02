/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createDeviceCalls } from './device.js';
import { MAX_FVF_DECL_SIZE, readDeclaration } from './fvf.js';
import { withMeshWork } from './mesh-work.js';

/**
 * A mesh the program holds - one of ours or its own ID3DXBaseMesh - read through its
 * vtable, the only way D3DX has to any mesh: its counts, its declaration, its attribute
 * table and its buffers under their locks.
 */

const D3D_OK = 0;
const D3DERR_INVALIDCALL = 0x8876086c;
const E_OUTOFMEMORY = 0x8007000e;
const D3DLOCK_READONLY = 0x10;
export const D3DXMESH_32BIT = 0x1;

/** ID3DXBaseMesh's slots, after IUnknown's three, in d3dx9mesh.h's order. */
export const MESH = Object.freeze({ GetNumFaces: 4, GetNumVertices: 5, GetDeclaration: 7,
    GetNumBytesPerVertex: 8, GetOptions: 9, GetDevice: 10, LockVertexBuffer: 15,
    UnlockVertexBuffer: 16, LockIndexBuffer: 17, UnlockIndexBuffer: 18, GetAttributeTable: 19,
    ConvertAdjacencyToPointReps: 21 });

/** MAX_FVF_DECL_SIZE elements of D3DVERTEXELEMENT9, eight bytes each. */
const DECLARATION_BYTES = MAX_FVF_DECL_SIZE * 8;
/** D3DXATTRIBUTERANGE: AttribId, FaceStart, FaceCount, VertexStart, VertexCount. */
const RANGE_BYTES = 20;

/**
 * @typedef {Object} MeshHost
 * @property {import('../common/guest.js').Guest} guest  the guest's memory at the process's width
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {{ allocate: (bytes: number) => number, free: (address: number) => any }} [heap]
 * @property {(call: { entry: number, args: number[], thread?: any }) => Promise<number>}
 *     [callGuest]
 * @property {() => any} [currentThread]
 */
/** @typedef {{ attribute: number, faceStart: number, faceCount: number }} AttributeRange */

/** @param {MeshHost} host */
export function createMeshAccess(host){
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
     * The mesh's vertices while they are locked; what the use answers, or why the lock failed.
     *
     * @template T
     * @param {number} mesh @param {any} thread @param {number} at @param {number} flags
     * @param {(base: number) => T | Promise<T>} use
     * @returns {Promise<T | number>}
     */
    const withVertexBuffer = async(mesh, thread, at, flags, use)=>{
        guest.setPtr(at, 0);
        const locked = await method(thread, mesh, MESH.LockVertexBuffer, [flags, at]);
        if (locked !== D3D_OK)
        {
            return locked;
        }
        let unlocked;
        let answer;
        try
        {
            answer = await use(guest.ptr(at));
        }
        finally
        {
            unlocked = await method(thread, mesh, MESH.UnlockVertexBuffer, []);
        }
        return unlocked === D3D_OK ? answer : unlocked;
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
     * The mesh's declaration, or the HRESULT that stands in its place.
     *
     * @param {number} mesh @param {any} thread
     * @returns {Promise<import('./fvf.js').VertexElement[] | number>}
     */
    const elementsOf = (mesh, thread)=>withScratch(DECLARATION_BYTES, async at=>{
        const declared = await method(thread, mesh, MESH.GetDeclaration, [at]);
        return declared === D3D_OK ? readDeclaration(guest, at) ?? D3DERR_INVALIDCALL : declared;
    });

    /**
     * The mesh's attribute table, empty for a mesh that has none.
     *
     * @param {number} mesh @param {any} thread
     * @returns {Promise<AttributeRange[] | number>}
     */
    const rangesOf = async(mesh, thread)=>{
        const count = await withScratch(4, async at=>{
            guest.set32(at, 0);
            const sized = await method(thread, mesh, MESH.GetAttributeTable, [0, at]);
            return sized === D3D_OK ? { ranges: guest.u32(at) } : sized;
        });
        if (typeof count === 'number' || count.ranges === 0)
        {
            return typeof count === 'number' ? count : [];
        }
        const bytes = count.ranges * RANGE_BYTES;
        return withScratch(bytes + 4, async rows=>{
            guest.set32(rows + bytes, count.ranges);
            const read = await method(thread, mesh, MESH.GetAttributeTable, [rows, rows + bytes]);
            return read !== D3D_OK ? read : Array.from({ length: count.ranges }, (_, i)=>({
                attribute: guest.u32(rows + i * RANGE_BYTES),
                faceStart: guest.u32(rows + i * RANGE_BYTES + 4),
                faceCount: guest.u32(rows + i * RANGE_BYTES + 8) }));
        });
    };

    return { method, withScratch, withIndexBuffer, withVertexBuffer, indicesOf, elementsOf,
        rangesOf };
}
