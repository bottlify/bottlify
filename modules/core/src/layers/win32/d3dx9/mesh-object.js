/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { writeRecords } from '../../../system/records.js';
import { bitsFloat } from '../../../system/floats.js';
import { guestFields } from '../../../system/port.js';
import { createComObject } from '../ole32/objects.js';
import { DEVICE, UNKNOWN_ADDREF, UNKNOWN_RELEASE, VERTEX_BUFFER, createDeviceCalls }
    from './device.js';
import { DECLTYPE, DECLUSAGE, MAX_FVF_DECL_SIZE, declarationSize, declaratorFromFvf,
    declVertexSize, fvfFromDeclarator, readDeclaration, typeBytes, writeDeclaration }
    from './fvf.js';
import { NO_FACE, adjacencyFromPointReps, attributeOrder, attributeTable,
    pointRepsFromAdjacency, pointRepsFromPositions, wordAt } from './mesh-topology.js';
import { withMeshWork } from './mesh-work.js';
import { indexBufferOf } from './mesh.js';
import { wholeAddress } from '../common/pointers.js';

/**
 * ID3DXMesh, D3DX's own: a vertex buffer and an index buffer made on the
 * program's device with its own CreateVertexBuffer and CreateIndexBuffer,
 * a vertex declaration made with CreateVertexDeclaration, and an attribute
 * buffer -- a DWORD a face -- in guest memory, with the attribute table
 * that names each subset's faces and vertices.
 *
 * Its vtable is ID3DXBaseMesh's and then ID3DXMesh's, in d3dx9mesh.h's order,
 * so what reaches a program's own mesh through its vtable (mesh.js) reaches
 * this one the same way. The buffers are locked through their own Lock and
 * Unlock; DrawSubset sets the declaration, stream 0 and the indices and
 * draws each range of the subset with DrawIndexedPrimitive -- the attribute
 * table's ranges, or, before there is a table, each run of faces the
 * attribute buffer gives the subset.
 *
 * OptimizeInplace sorts the faces by attribute (ATTRSORT, which VERTEXCACHE
 * and STRIPREORDER do too: neither reorders for a cache here) and, unless
 * IGNOREVERTS, the vertices in the order the sorted faces first use them,
 * the ones no face uses dropped for COMPACT; it then builds the attribute
 * table. Cloning converts each element the two declarations share by usage
 * and index: the same type copied, floats to more or fewer floats (a fourth
 * component 1, the others 0) and colours to and from four floats.
 */

const IID_ID3DXBASEMESH = '{7ED943DD-52E8-40B5-A8D8-76685C406330}';
const IID_ID3DXMESH = '{4020E5C2-1403-4929-883F-E2E849FAC195}';

const D3D_OK = 0;
const D3DERR_INVALIDCALL = 0x8876086c;
const E_OUTOFMEMORY = 0x8007000e;
const D3DLOCK_READONLY = 0x10;
const D3DPT_TRIANGLELIST = 4;
const D3DXMESH_32BIT = 0x1;

/** D3DXMESHOPT flags, and those of them that are no D3DXMESH option. */
const MESHOPT = Object.freeze({ COMPACT: 0x01000000, ATTRSORT: 0x02000000,
    VERTEXCACHE: 0x04000000, STRIPREORDER: 0x08000000, IGNOREVERTS: 0x10000000 });
const MESHOPT_BITS = 0x3f400000;

/**
 * The vertex buffer's usage and pool from D3DXMESH options: each VB_ option
 * (and those for both buffers) as the D3DUSAGE it stands for, and the pool.
 *
 * @param {number} options
 */
function vertexBufferOf(options){
    /** @type {[number, number][]} */
    const usages = [[0x2, 0x20], [0x4, 0x40], [0x8, 0x80], [0x4000, 0x100], [0x40, 0x8],
        [0x80, 0x200], [0x8000, 0x10]];
    const usage = usages.reduce((sum, [option, use])=>(options & option ? sum | use : sum), 0);
    const pool = options & 0x10 ? 2 : options & 0x20 ? 1 : 0;
    return { usage, pool };
}

/** 1 as a float's bits. */
const ONE_BITS = 0x3f800000;

/**
 * One vertex's elements in another declaration's layout: each element of
 * `to` from the element of `from` with the same usage and index.
 *
 * @param {import('./fvf.js').VertexElement[]} from @param {import('./fvf.js').VertexElement[]} to
 * @returns {(source: DataView, target: DataView, src?: number, dst?: number) => void}
 */
export function vertexConverter(from, to){
    const floats = (/** @type {number} */ type)=>(type <= DECLTYPE.FLOAT4 ? type + 1 : 0);
    /** @type {((source: DataView, target: DataView, src: number, dst: number) => void)[]} */
    const steps = [];
    for (const out of to.filter(e=>e.stream === 0))
    {
        const given = from.find(e=>e.stream === 0 && e.usage === out.usage
            && e.usageIndex === out.usageIndex);
        if (!given)
        {
            continue;
        }
        const [a, b] = [given.offset, out.offset];
        if (given.type === out.type)
        {
            const length = typeBytes(out.type);
            steps.push((source, target, src, dst)=>{
                for (let k = 0; k < length; k++)
                {
                    target.setUint8(dst + b + k, source.getUint8(src + a + k));
                }
            });
        }
        else if (floats(given.type) && floats(out.type))
        {
            const [have, want] = [floats(given.type), floats(out.type)];
            steps.push((source, target, src, dst)=>{
                for (let k = 0; k < want; k++)
                {
                    // Copied as a word: a NaN's bits do not outlive a number.
                    const word = k < have ? source.getUint32(src + a + k * 4, true)
                        : k === 3 ? ONE_BITS : 0;
                    target.setUint32(dst + b + k * 4, word, true);
                }
            });
        }
        else if (given.type === DECLTYPE.D3DCOLOR && out.type === DECLTYPE.FLOAT4)
        {
            // D3DCOLOR is B, G, R, A in memory; the floats are R, G, B, A.
            steps.push((source, target, src, dst)=>{
                for (let k = 0; k < 4; k++)
                {
                    const byte = k === 3 ? 3 : 2 - k;
                    target.setFloat32(dst + b + k * 4, source.getUint8(src + a + byte) / 255, true);
                }
            });
        }
        else if (given.type === DECLTYPE.FLOAT4 && out.type === DECLTYPE.D3DCOLOR)
        {
            steps.push((source, target, src, dst)=>{
                for (let k = 0; k < 4; k++)
                {
                    const byte = k === 3 ? 3 : 2 - k;
                    const value = source.getFloat32(src + a + k * 4, true);
                    const channel = Math.round(Math.min(1, Math.max(0, value)) * 255);
                    target.setUint8(dst + b + byte, channel);
                }
            });
        }
    }
    return (source, target, src = 0, dst = 0)=>{
        for (const step of steps)
        {
            step(source, target, src, dst);
        }
    };
}

/**
 * @typedef {Object} MeshHost
 * @property {import('../common/guest.js').Guest} guest  the guest's memory at the process's width
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {{ allocate: (bytes: number) => number, free: (address: number) => any }} [heap]
 * @property {(call: { entry: number, args: number[], thread?: any }) => Promise<number>}
 *     [callGuest]
 * @property {() => any} [currentThread]
 * @property {{ publish: (object: any, interfaceId: string) => number }} [vtables]
 */

/**
 * What a mesh is made of.
 *
 * @typedef {Object} MeshSpec
 * @property {number} device
 * @property {number} faces
 * @property {number} vertices
 * @property {number} options
 * @property {import('./fvf.js').VertexElement[]} elements
 * @property {number} fvf  0 for a declaration no FVF lays out.
 */

/**
 * @param {MeshHost} host
 * @param {{ giveBuffer: (out: number, bytes: Uint8Array) => number }} buffers
 */
export function createMeshObjects(host, buffers){
    const { method, pointer } = createDeviceCalls(host);
    const { guest } = host;
    const heap = ()=>/** @type {NonNullable<MeshHost['heap']>} */ (host.heap);
    /** Meshes by the interface pointer a program holds. @type {Map<number, any>} */
    const byPointer = new Map();

    /**
     * Scratch memory for a call's out-values, given back however the work ends.
     *
     * @template T
     * @param {number} bytes @param {(at: number) => Promise<T>} work
     * @returns {Promise<T | number>}
     */
    const withScratch = async(bytes, work)=>{
        const at = heap().allocate(bytes);
        if (at === 0)
        {
            return E_OUTOFMEMORY;
        }
        try
        {
            return await work(at);
        }
        finally
        {
            heap().free(at);
        }
    };

    /** @param {any} state */
    const indexBytes = state=>(state.options & D3DXMESH_32BIT ? 4 : 2);

    /**
     * Only use the guest address while the buffer is locked. Unlock may
     * run guest code and invalidate views of the buffer.
     *
     * @template T
     * @param {any} thread @param {number} buffer @param {number} flags
     * @param {(address: number) => T} use
     * @returns {Promise<T | number>}
     */
    const withLock = (thread, buffer, flags, use)=>withScratch(pointer, async at=>{
        guest.setPtr(at, 0);
        const locked = await method(thread, buffer, VERTEX_BUFFER.Lock, [0, 0, at, flags]);
        if (locked !== D3D_OK)
        {
            return locked;
        }
        try
        {
            return use(guest.ptr(at));
        }
        finally
        {
            await method(thread, buffer, VERTEX_BUFFER.Unlock, []);
        }
    });

    /** @param {any} state @param {any} thread @param {import('./mesh-work.js').MeshWork} work */
    const readIndices = (state, thread, work)=>withLock(thread, state.ib, D3DLOCK_READONLY,
        address=>work.indices(state.faces * 3, indexBytes(state) === 4, address));

    /** @param {any} state @param {ArrayLike<number>} indices @param {any} thread */
    const writeIndices = (state, indices, thread)=>withLock(thread, state.ib, 0, address=>{
        const size = indexBytes(state);
        const Index = size === 4 ? Uint32Array : Uint16Array;
        if (indices instanceof Index)
        {
            guest.setBytes(address, new Uint8Array(indices.buffer, indices.byteOffset,
                indices.byteLength));
        }
        else
        {
            writeRecords(guest, address, indices.length * size, (chunk, offset)=>{
                const out = new DataView(chunk.buffer, chunk.byteOffset, chunk.length);
                for (let i = 0; i < chunk.length; i += size)
                {
                    const value = indices[(offset + i) / size];
                    if (size === 4)
                    {
                        out.setUint32(i, value, true);
                    }
                    else
                    {
                        out.setUint16(i, value, true);
                    }
                }
            }, size);
        }
        return D3D_OK;
    });

    /** @param {any} state @param {any} thread @param {import('./mesh-work.js').MeshWork} work */
    const readVertices = (state, thread, work)=>withLock(thread, state.vb, D3DLOCK_READONLY,
        address=>{
            const length = state.vertices * state.stride;
            return guest.snapshot(address, length, work.bytes(length));
        });

    /**
     * @param {any} state @param {any} thread
     * @param {(chunk: Uint8Array, offset: number) => void} fill
     */
    const writeVertices = (state, thread, fill)=>{
        const { stride, vertices, vb } = state;
        return withLock(thread, vb, 0, address=>{
            writeRecords(guest, address, stride * vertices, fill, stride);
            return D3D_OK;
        });
    };

    /**
     * Each vertex's position, as the declaration places it.
     *
     * @param {any} state @param {Uint8Array} bytes
     * @returns {import('./mesh-topology.js').Positions | null}
     */
    const positionsOf = (state, bytes)=>{
        const element = state.elements.find((/** @type {any} */ e)=>e.stream === 0
            && e.usageIndex === 0 && (e.usage === DECLUSAGE.POSITION
                || e.usage === DECLUSAGE.POSITIONT));
        if (!element || element.type < DECLTYPE.FLOAT3 || element.type > DECLTYPE.FLOAT4)
        {
            return null;
        }
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        return { length: state.vertices, get: (i, axis)=>
            view.getFloat32(i * state.stride + element.offset + axis * 4, true) };
    };

    /** @param {any} state @param {import('./mesh-work.js').MeshWork} work */
    const sortAttributes = (state, work)=>{
        const values = work.words(state.faces);
        const attributes = wordsAt(state.attributes, state.faces);
        const order = attributeOrder(attributes, work);
        for (let i = 0; i < order.length; i++)
        {
            values[i] = wordAt(attributes, order[i]);
        }
        return { order, values };
    };

    /** Borrow only until the next device call. @param {number} at @param {number} count */
    const wordsAt = (at, count)=>guestFields(guest, at, count * 4);

    /** @param {number} at @param {ArrayLike<number>} values */
    const putAll = (at, values)=>{
        if (values instanceof Uint32Array)
        {
            guest.setBytes(at, new Uint8Array(values.buffer, values.byteOffset, values.byteLength));
            return;
        }
        writeRecords(guest, at, values.length * 4, (chunk, offset)=>{
            const out = new DataView(chunk.buffer, chunk.byteOffset, chunk.length);
            for (let i = 0; i < chunk.length; i += 4)
            {
                out.setUint32(i, values[(offset + i) / 4], true);
            }
        }, 4);
    };

    /**
     * A mesh made on a device: its buffers, its declaration, its attribute
     * buffer zeroed, and the object published.
     *
     * @param {MeshSpec} spec @param {any} thread
     * @returns {Promise<{ answer: number, pointer: number, state: any }>}
     */
    const make = async(spec, thread)=>{
        /** @param {number} answer */
        const failed = answer=>({ answer, pointer: 0, state: null });
        const stride = declVertexSize(spec.elements, 0);
        const wide = (spec.options & D3DXMESH_32BIT) !== 0;
        /** @type {number[]} */
        const made = [];
        const answer = await withScratch(pointer + declarationSize(spec.elements), async at=>{
            guest.setPtr(at, 0);
            const vb = vertexBufferOf(spec.options);
            const ib = indexBufferOf(spec.options);
            let result = await method(thread, spec.device, DEVICE.CreateVertexBuffer,
                [spec.vertices * stride, vb.usage, spec.fvf, vb.pool, at, 0]);
            if (result !== D3D_OK)
            {
                return result;
            }
            made.push(guest.ptr(at));
            guest.setPtr(at, 0);
            result = await method(thread, spec.device, DEVICE.CreateIndexBuffer,
                [spec.faces * 3 * (wide ? 4 : 2), ib.usage, ib.format, ib.pool, at, 0]);
            if (result !== D3D_OK)
            {
                return result;
            }
            made.push(guest.ptr(at));
            writeDeclaration(guest, at + pointer, spec.elements);
            guest.setPtr(at, 0);
            result = await method(thread, spec.device, DEVICE.CreateVertexDeclaration,
                [at + pointer, at]);
            if (result !== D3D_OK)
            {
                return result;
            }
            made.push(guest.ptr(at));
            return D3D_OK;
        });
        const release = async()=>{
            for (const object of made)
            {
                await method(thread, object, UNKNOWN_RELEASE, []);
            }
        };
        if (answer !== D3D_OK)
        {
            await release();
            return failed(answer);
        }
        const attributes = heap().allocate(spec.faces * 4);
        if (attributes === 0)
        {
            await release();
            return failed(E_OUTOFMEMORY);
        }
        guest.fill(attributes, 0, spec.faces * 4);
        await method(thread, spec.device, UNKNOWN_ADDREF, []);
        const [vb, ib, declared] = made;
        const state = { device: spec.device, options: spec.options, fvf: spec.fvf,
            elements: spec.elements, stride, faces: spec.faces, vertices: spec.vertices, vb, ib,
            declared, attributes, /** @type {import('./mesh-topology.js').AttributeRange[]} */
            table: [], pointer: 0 };
        const object = publish(state);
        if (!object)
        {
            await letGo(state, thread);
            return failed(E_OUTOFMEMORY);
        }
        return { answer: D3D_OK, pointer: state.pointer, state };
    };

    /**
     * The mesh object, published; null when it could not be.
     *
     * @param {any} state
     */
    const publish = state=>{
        const object = createComObject(IID_ID3DXMESH, { interfaces: [baseMesh, mesh], state,
            // Run inside the dispatch of the Release that ends the mesh, before it
            // awaits anything: the thread asked for is that Release's caller.
            lastRelease: ()=>letGo(state, host.currentThread?.()),
            destroy: ()=>{
                byPointer.delete(state.pointer);
                heap().free(state.attributes);
            } });
        state.pointer = /** @type {NonNullable<MeshHost['vtables']>} */ (host.vtables)
            .publish(object, IID_ID3DXMESH);
        if (state.pointer === 0)
        {
            object.release();
            return null;
        }
        byPointer.set(state.pointer, object);
        return object;
    };

    /**
     * What a mesh holds on the device, let go as its last reference goes.
     *
     * @param {any} state @param {any} thread
     */
    const letGo = async(state, thread)=>{
        await null;
        for (const object of [state.vb, state.ib, state.declared, state.device])
        {
            await method(thread, object, UNKNOWN_RELEASE, []);
        }
    };

    /**
     * A method whose work calls into the guest: run once its invoke has
     * returned, on the thread whose call it answers.
     *
     * @param {string} name @param {number} argBytes
     * @param {(state: any, args: number[], thread: any) => Promise<number>} work
     * @param {(state: any, args: number[]) => boolean} [refused]  Checked first, at once.
     * @param {{ floats?: Record<number, 'f32'> }} [marshal]  A FLOAT by value, by dword
     *     counting `this`: the bridge's `floats`.
     * @returns {import('../ole32/objects.js').ComMethod}
     */
    const later = (name, argBytes, work, refused, marshal = {})=>({ name, argBytes,
        ...marshal,
        invoke: (object, args)=>{
            if (refused?.(object.state, args))
            {
                return D3DERR_INVALIDCALL;
            }
            const thread = host.currentThread?.();
            return Promise.resolve().then(()=>work(object.state, args, thread));
        } });

    /**
     * Before there is a table, collect only matching runs. Drawing them
     * can call the guest, so no attribute buffer view may outlive this scan.
     *
     * @param {any} state @param {number} id
     */
    const rangesOf = (state, id)=>{
        /** @type {import('./mesh-topology.js').AttributeRange[]} */
        const ranges = [];
        for (let face = 0; face < state.faces; face++)
        {
            if (guest.u32(state.attributes + face * 4) !== id)
            {
                continue;
            }
            const last = ranges.at(-1);
            if (last && last.faceStart + last.faceCount === face)
            {
                last.faceCount++;
            }
            else
            {
                ranges.push({ id, faceStart: face, faceCount: 1, vertexStart: 0,
                    vertexCount: state.vertices });
            }
        }
        return ranges;
    };

    /**
     * A copy of a mesh in another declaration, on a device, with its own
     * options: the vertices converted, the indices, attributes and attribute
     * table as they are.
     *
     * @param {any} state @param {number} options
     * @param {import('./fvf.js').VertexElement[]} elements @param {number} fvf
     * @param {number} device @param {number} out @param {any} thread
     * @returns {Promise<number>}
     */
    const clone = (state, options, elements, fvf, device, out, thread)=>withMeshWork(guest,
        work=>copyMesh(state, options, elements, fvf, device, out, thread, work));

    /**
     * @param {any} state @param {number} options
     * @param {import('./fvf.js').VertexElement[]} elements @param {number} fvf
     * @param {number} device @param {number} out @param {any} thread
     * @param {import('./mesh-work.js').MeshWork} work
     */
    const copyMesh = async(state, options, elements, fvf, device, out, thread, work)=>{
        const indices = await readIndices(state, thread, work);
        if (typeof indices === 'number')
        {
            return indices;
        }
        if (!(options & D3DXMESH_32BIT) && indices.some(index=>index > 0xffff))
        {
            return D3DERR_INVALIDCALL;
        }
        const vertices = await readVertices(state, thread, work);
        if (typeof vertices === 'number')
        {
            return vertices;
        }
        const made = await make({ device, faces: state.faces, vertices: state.vertices, options,
            elements, fvf }, thread);
        if (made.answer !== D3D_OK)
        {
            return made.answer;
        }
        const copy = made.state;
        const convert = vertexConverter(state.elements, elements);
        const source = new DataView(vertices.buffer, vertices.byteOffset, vertices.byteLength);
        const from = state.stride;
        const to = copy.stride;
        const written = await writeVertices(copy, thread, (chunk, offset)=>{
            // Fields missing from the source declaration and gaps are zero.
            chunk.fill(0);
            const target = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
            let src = offset / to * from;
            for (let dst = 0; dst < chunk.length; dst += to, src += from)
            {
                convert(source, target, src, dst);
            }
        });
        const answer = written !== D3D_OK ? written : await writeIndices(copy, indices, thread);
        if (answer !== D3D_OK)
        {
            await method(thread, made.pointer, UNKNOWN_RELEASE, []);
            return answer;
        }
        guest.copy(copy.attributes, state.attributes, state.faces * 4);
        copy.table = state.table.map((/** @type {any} */ range)=>({ ...range }));
        guest.setPtr(out, made.pointer);
        return D3D_OK;
    };

    /**
     * OptimizeInplace's work.
     *
     * @param {any} state @param {number[]} args @param {any} thread
     * @returns {Promise<number>}
     */
    const optimize = (state, args, thread)=>withMeshWork(guest, work=>reorder(state, args,
        thread, work));

    /** @param {any} state @param {number[]} args @param {any} thread
     * @param {import('./mesh-work.js').MeshWork} work */
    const reorder = async(state, args, thread, work)=>{
        const [flags, adjacencyIn, adjacencyOut, faceRemap, vertexRemap] = args;
        const indices = await readIndices(state, thread, work);
        if (typeof indices === 'number')
        {
            return indices;
        }
        const sorts = (flags & (MESHOPT.ATTRSORT | MESHOPT.VERTEXCACHE | MESHOPT.STRIPREORDER))
            !== 0;
        // Borrow the attributes for sorting only. Keep the sorted result
        // through device calls, without retaining a view of guest memory.
        const sorted = sorts ? sortAttributes(state, work) : null;
        const order = sorted?.order;
        const ignore = flags & MESHOPT.IGNOREVERTS;
        // Store the new index plus one, leaving zero for unused vertices.
        // Sparse meshes and out-of-range indices retain the map path.
        const dense = !ignore && state.vertices <= indices.length
            && indices.every(index=>index < state.vertices)
            ? work.words(state.vertices).fill(0) : null;
        /** @type {Map<number, number> | null} */
        const sparse = ignore || dense ? null : new Map();
        let used = 0;
        // In face order, the lock snapshot can be renumbered in place
        // unless adjacency generation still needs the old indices.
        const generate = wholeAddress(adjacencyOut) !== 0 && wholeAddress(adjacencyIn) === 0;
        const newIndices = !order && !generate ? indices
            : work.indices(indices.length, indexBytes(state) === 4);
        for (let i = 0; i < newIndices.length; i++)
        {
            const old = indices[order ? order[Math.floor(i / 3)] * 3 + i % 3 : i];
            if (dense)
            {
                dense[old] ||= ++used;
                newIndices[i] = dense[old] - 1;
            }
            else if (sparse)
            {
                const index = sparse.get(old) ?? used;
                if (index === used)
                {
                    sparse.set(old, used++);
                }
                newIndices[i] = index;
            }
            else
            {
                newIndices[i] = old;
            }
        }
        const compact = flags & MESHOPT.COMPACT;
        const kept = ignore ? null : work.words(compact ? used : state.vertices);
        if (kept && dense)
        {
            for (let old = 0; old < dense.length; old++)
            {
                if (dense[old])
                {
                    kept[dense[old] - 1] = old;
                }
                else if (!compact)
                {
                    kept[used++] = old;
                }
            }
        }
        if (kept && sparse)
        {
            let at = 0;
            for (const old of sparse.keys())
            {
                kept[at++] = old;
            }
            if (!compact)
            {
                for (let vertex = 0; vertex < state.vertices; vertex++)
                {
                    if (!sparse.has(vertex))
                    {
                        kept[at++] = vertex;
                    }
                }
            }
        }
        /** @type {Uint8Array | undefined} */
        let original;
        /** @type {Uint32Array | null} */
        let adjacency = null;
        if (wholeAddress(adjacencyOut) !== 0)
        {
            /** @type {import('./mesh-topology.js').Words | null} */
            let given = wholeAddress(adjacencyIn) !== 0
                ? wordsAt(adjacencyIn, state.faces * 3) : null;
            if (!given)
            {
                const bytes = await readVertices(state, thread, work);
                if (typeof bytes === 'number')
                {
                    return bytes;
                }
                original = bytes;
                const positions = positionsOf(state, bytes);
                if (!positions)
                {
                    return D3DERR_INVALIDCALL;
                }
                const reps = pointRepsFromPositions(positions, 0, work);
                given = adjacencyFromPointReps(indices, reps, work);
            }
            if (order)
            {
                adjacency = work.words(newIndices.length);
                const faceOf = work.words(order.length);
                order.forEach((old, i)=>{ faceOf[old] = i; });
                for (let i = 0; i < adjacency.length; i++)
                {
                    const other = wordAt(given, order[Math.floor(i / 3)] * 3 + i % 3);
                    adjacency[i] = faceOf[other] ?? NO_FACE;
                }
            }
            else if (given instanceof Uint32Array)
            {
                adjacency = given;
            }
            else
            {
                adjacency = work.words(newIndices.length);
                for (let i = 0; i < adjacency.length; i++)
                {
                    const other = wordAt(given, i);
                    adjacency[i] = other < state.faces ? other : NO_FACE;
                }
            }
        }
        if (kept && (kept.length !== state.vertices || kept.some((old, i)=>old !== i)))
        {
            const bytes = original ?? await readVertices(state, thread, work);
            if (typeof bytes === 'number')
            {
                return bytes;
            }
            const stride = state.stride;
            const written = await writeVertices(state, thread, (chunk, offset)=>{
                // COMPACT shrinks the logical vertex count. The unused tail
                // of the original allocation still has to read back as zero.
                let at = 0;
                for (let i = offset / stride; i < kept.length && at < chunk.length; i++)
                {
                    const from = kept[i] * stride;
                    for (let k = 0; k < stride; k++)
                    {
                        chunk[at++] = bytes[from + k];
                    }
                }
                chunk.fill(0, at);
            });
            if (written !== D3D_OK)
            {
                return written;
            }
            state.vertices = kept.length;
        }
        const answer = await writeIndices(state, newIndices, thread);
        if (answer !== D3D_OK)
        {
            return answer;
        }
        if (sorted)
        {
            putAll(state.attributes, sorted.values);
            state.table = attributeTable(sorted.values, newIndices);
        }
        if (adjacency)
        {
            putAll(adjacencyOut, adjacency);
        }
        if (wholeAddress(faceRemap) !== 0)
        {
            if (order)
            {
                putAll(faceRemap, order);
            }
            else
            {
                writeRecords(guest, faceRemap, state.faces * 4, (chunk, offset)=>{
                    const words = new DataView(chunk.buffer, chunk.byteOffset, chunk.length);
                    for (let i = 0; i < chunk.length; i += 4)
                    {
                        words.setUint32(i, (offset + i) / 4, true);
                    }
                }, 4);
            }
        }
        if (wholeAddress(vertexRemap) !== 0)
        {
            const remap = kept ?? work.words(state.vertices);
            if (!kept)
            {
                for (let i = 0; i < remap.length; i++)
                {
                    remap[i] = i;
                }
            }
            return buffers.giveBuffer(wholeAddress(vertexRemap), new Uint8Array(remap.buffer,
                remap.byteOffset, remap.byteLength));
        }
        return D3D_OK;
    };

    /** @param {number} flags */
    const badFlags = flags=>(flags & (MESHOPT.COMPACT | MESHOPT.ATTRSORT | MESHOPT.VERTEXCACHE
        | MESHOPT.STRIPREORDER)) === 0 || (flags & (MESHOPT.VERTEXCACHE | MESHOPT.STRIPREORDER))
        === (MESHOPT.VERTEXCACHE | MESHOPT.STRIPREORDER);

    /** ID3DXBaseMesh's methods, after IUnknown's, in order. @type {import('../ole32/objects.js').ComMethod[]} */
    const BASE_METHODS = [
        /** HRESULT DrawSubset(DWORD AttribId) */
        later('DrawSubset', 8, async(state, [id], thread)=>{
            const wanted = id >>> 0;
            // SetAttributeTable replaces the whole list. This reference
            // remains stable across device calls without filtering a copy.
            const ranges = state.table.length ? state.table : rangesOf(state, wanted);
            let first = 0;
            while (first < ranges.length && ranges[first].id !== wanted)
            {
                first++;
            }
            if (first === ranges.length)
            {
                return D3D_OK;
            }
            await method(thread, state.device, DEVICE.SetVertexDeclaration, [state.declared]);
            await method(thread, state.device, DEVICE.SetStreamSource, [0, state.vb, 0,
                state.stride]);
            await method(thread, state.device, DEVICE.SetIndices, [state.ib]);
            for (let i = first; i < ranges.length; i++)
            {
                const range = ranges[i];
                if (range.id !== wanted)
                {
                    continue;
                }
                const drawn = await method(thread, state.device, DEVICE.DrawIndexedPrimitive,
                    [D3DPT_TRIANGLELIST, 0, range.vertexStart, range.vertexCount,
                        range.faceStart * 3, range.faceCount]);
                if (drawn !== D3D_OK)
                {
                    return drawn;
                }
            }
            return D3D_OK;
        }),
        { sig: 'DWORD GetNumFaces()', name: 'GetNumFaces', invoke: object=>object.state.faces },
        { sig: 'DWORD GetNumVertices()', name: 'GetNumVertices',
            invoke: object=>object.state.vertices },
        { sig: 'DWORD GetFVF()', name: 'GetFVF', invoke: object=>object.state.fvf },
        { sig: 'HRESULT GetDeclaration(D3DVERTEXELEMENT9 Declaration[MAX_FVF_DECL_SIZE])',
            name: 'GetDeclaration', invoke: (object, [out])=>{
                if (wholeAddress(out) === 0)
                {
                    return D3DERR_INVALIDCALL;
                }
                writeDeclaration(guest, out, object.state.elements);
                return D3D_OK;
            } },
        { sig: 'DWORD GetNumBytesPerVertex()', name: 'GetNumBytesPerVertex',
            invoke: object=>object.state.stride },
        { sig: 'DWORD GetOptions()', name: 'GetOptions', invoke: object=>object.state.options },
        /** HRESULT GetDevice(LPDIRECT3DDEVICE9 *ppDevice) -- a reference the caller releases. */
        later('GetDevice', 8, async(state, [out], thread)=>{
            await method(thread, state.device, UNKNOWN_ADDREF, []);
            guest.setPtr(out, state.device);
            return D3D_OK;
        }, (_, [out])=>wholeAddress(out) === 0),
        /**
         * HRESULT CloneMeshFVF(DWORD Options, DWORD FVF, LPDIRECT3DDEVICE9 pD3DDevice,
         *     LPD3DXMESH *ppCloneMesh)
         */
        later('CloneMeshFVF', 20, (state, [options, fvf, device, out], thread)=>clone(state,
            options >>> 0, /** @type {any} */ (declaratorFromFvf(fvf >>> 0)), fvf >>> 0,
            wholeAddress(device), wholeAddress(out), thread), (_, [, fvf, device, out])=>{
            if (wholeAddress(out) !== 0)
            {
                guest.setPtr(out, 0);
            }
            return wholeAddress(out) === 0 || wholeAddress(device) === 0
                || !declaratorFromFvf(fvf >>> 0);
        }),
        /**
         * HRESULT CloneMesh(DWORD Options, const D3DVERTEXELEMENT9 *pDeclaration,
         *     LPDIRECT3DDEVICE9 pD3DDevice, LPD3DXMESH *ppCloneMesh)
         */
        later('CloneMesh', 20, (state, [options, declaration, device, out], thread)=>{
            const elements = /** @type {any} */ (readDeclaration(guest, declaration));
            return clone(state, options >>> 0, elements, fvfFromDeclarator(elements) ?? 0,
                wholeAddress(device), wholeAddress(out), thread);
        }, (_, [, declaration, device, out])=>{
            if (wholeAddress(out) !== 0)
            {
                guest.setPtr(out, 0);
            }
            return wholeAddress(out) === 0 || wholeAddress(device) === 0
                || wholeAddress(declaration) === 0 || !readDeclaration(guest, declaration);
        }),
        /** HRESULT GetVertexBuffer(LPDIRECT3DVERTEXBUFFER9 *ppVB) */
        later('GetVertexBuffer', 8, async(state, [out], thread)=>{
            await method(thread, state.vb, UNKNOWN_ADDREF, []);
            guest.setPtr(out, state.vb);
            return D3D_OK;
        }, (_, [out])=>wholeAddress(out) === 0),
        /** HRESULT GetIndexBuffer(LPDIRECT3DINDEXBUFFER9 *ppIB) */
        later('GetIndexBuffer', 8, async(state, [out], thread)=>{
            await method(thread, state.ib, UNKNOWN_ADDREF, []);
            guest.setPtr(out, state.ib);
            return D3D_OK;
        }, (_, [out])=>wholeAddress(out) === 0),
        /** HRESULT LockVertexBuffer(DWORD Flags, LPVOID *ppData) */
        later('LockVertexBuffer', 12, (state, [flags, out], thread)=>method(thread, state.vb,
            VERTEX_BUFFER.Lock, [0, 0, wholeAddress(out), flags >>> 0]),
        (_, [, out])=>wholeAddress(out) === 0),
        /** HRESULT UnlockVertexBuffer() */
        later('UnlockVertexBuffer', 4, (state, _, thread)=>method(thread, state.vb,
            VERTEX_BUFFER.Unlock, [])),
        /** HRESULT LockIndexBuffer(DWORD Flags, LPVOID *ppData) */
        later('LockIndexBuffer', 12, (state, [flags, out], thread)=>method(thread, state.ib,
            VERTEX_BUFFER.Lock, [0, 0, wholeAddress(out), flags >>> 0]),
        (_, [, out])=>wholeAddress(out) === 0),
        /** HRESULT UnlockIndexBuffer() */
        later('UnlockIndexBuffer', 4, (state, _, thread)=>method(thread, state.ib,
            VERTEX_BUFFER.Unlock, [])),
        { sig: 'HRESULT GetAttributeTable(D3DXATTRIBUTERANGE *pAttribTable, '
              + 'DWORD *pAttribTableSize)',
        name: 'GetAttributeTable', invoke: (object, [table, size])=>{
            const ranges = object.state.table;
            if (wholeAddress(table) !== 0)
            {
                writeRecords(guest, table, ranges.length * 20, (chunk, offset)=>{
                    const out = new DataView(chunk.buffer, chunk.byteOffset, chunk.length);
                    for (let i = offset / 20, at = 0; at < chunk.length; i++, at += 20)
                    {
                        const range = ranges[i];
                        out.setUint32(at + 0, range.id, true);
                        out.setUint32(at + 4, range.faceStart, true);
                        out.setUint32(at + 8, range.faceCount, true);
                        out.setUint32(at + 12, range.vertexStart, true);
                        out.setUint32(at + 16, range.vertexCount, true);
                    }
                }, 20);
            }
            if (wholeAddress(size) !== 0)
            {
                guest.set32(size, ranges.length);
            }
            return D3D_OK;
        } },
        /** HRESULT ConvertPointRepsToAdjacency(const DWORD *pPRep, DWORD *pAdjacency) */
        later('ConvertPointRepsToAdjacency', 12, (state, [reps, out], thread)=>
            withMeshWork(guest, async work=>{
                const indices = await readIndices(state, thread, work);
                if (typeof indices === 'number')
                {
                    return indices;
                }
                const given = wholeAddress(reps) === 0 ? state.vertices
                    : wordsAt(reps, state.vertices);
                putAll(out, adjacencyFromPointReps(indices, given, work));
                return D3D_OK;
            }), (_, [, out])=>wholeAddress(out) === 0),
        /** HRESULT ConvertAdjacencyToPointReps(const DWORD *pAdjacency, DWORD *pPRep) */
        later('ConvertAdjacencyToPointReps', 12, (state, [adjacency, out], thread)=>
            withMeshWork(guest, async work=>{
                const indices = await readIndices(state, thread, work);
                if (typeof indices === 'number')
                {
                    return indices;
                }
                putAll(out, pointRepsFromAdjacency(indices,
                    wordsAt(adjacency, state.faces * 3), state.vertices, work));
                return D3D_OK;
            }), (_, [adjacency, out])=>wholeAddress(adjacency) === 0 || wholeAddress(out) === 0),
        /** HRESULT GenerateAdjacency(FLOAT Epsilon, DWORD *pAdjacency) */
        later('GenerateAdjacency', 12, (state, [epsilon, out], thread)=>
            withMeshWork(guest, async work=>{
                const indices = await readIndices(state, thread, work);
                if (typeof indices === 'number')
                {
                    return indices;
                }
                const bytes = await readVertices(state, thread, work);
                if (typeof bytes === 'number')
                {
                    return bytes;
                }
                const positions = positionsOf(state, bytes);
                if (!positions)
                {
                    return D3DERR_INVALIDCALL;
                }
                const within = bitsFloat(epsilon);
                const reps = pointRepsFromPositions(positions, within, work);
                putAll(out, adjacencyFromPointReps(indices, reps, work));
                return D3D_OK;
            }), (_, [epsilon, out])=>wholeAddress(out) === 0
            || !(bitsFloat(epsilon) >= 0),
        { floats: { 1: 'f32' } }),
        /**
         * HRESULT UpdateSemantics(D3DVERTEXELEMENT9 Declaration[MAX_FVF_DECL_SIZE]) --
         * the same vertices read another way: a declaration wider than they are is
         * refused.
         */
        later('UpdateSemantics', 8, async(state, [declaration], thread)=>{
            const elements = /** @type {any} */ (readDeclaration(guest, declaration));
            const made = await withScratch(pointer + MAX_FVF_DECL_SIZE * 8, async at=>{
                writeDeclaration(guest, at + pointer, elements);
                const answer = await method(thread, state.device, DEVICE.CreateVertexDeclaration,
                    [at + pointer, at]);
                return answer === D3D_OK ? { declared: guest.ptr(at) } : answer;
            });
            if (typeof made === 'number')
            {
                return made;
            }
            await method(thread, state.declared, UNKNOWN_RELEASE, []);
            state.declared = made.declared;
            state.elements = elements;
            state.fvf = fvfFromDeclarator(elements) ?? 0;
            return D3D_OK;
        }, (state, [declaration])=>{
            const elements = wholeAddress(declaration) === 0 ? null
                : readDeclaration(guest, declaration);
            return !elements || declVertexSize(elements, 0) > state.stride;
        }),
    ];

    /** ID3DXMesh's own methods, after the base mesh's. @type {import('../ole32/objects.js').ComMethod[]} */
    const MESH_METHODS = [
        { sig: 'HRESULT LockAttributeBuffer(DWORD Flags, DWORD **ppData)',
            name: 'LockAttributeBuffer', invoke: (object, [, out])=>{
                if (wholeAddress(out) === 0)
                {
                    return D3DERR_INVALIDCALL;
                }
                guest.setPtr(out, object.state.attributes);
                return D3D_OK;
            } },
        { sig: 'HRESULT UnlockAttributeBuffer()', name: 'UnlockAttributeBuffer',
            invoke: ()=>D3D_OK },
        /**
         * HRESULT Optimize(DWORD Flags, const DWORD *pAdjacencyIn, DWORD *pAdjacencyOut,
         *     DWORD *pFaceRemap, LPD3DXBUFFER *ppVertexRemap, LPD3DXMESH *ppOptMesh)
         *
         * A clone with the options among the flags, then OptimizeInplace on it.
         */
        later('Optimize', 28, async(state, args, thread)=>{
            const [flags, adjacencyIn, adjacencyOut, faceRemap, vertexRemap, out] = args;
            const answer = await clone(state, flags & ~MESHOPT_BITS, state.elements, state.fvf,
                state.device, wholeAddress(out), thread);
            if (answer !== D3D_OK)
            {
                return answer;
            }
            const copy = byPointer.get(guest.ptr(out)).state;
            const optimized = await optimize(copy, [flags, adjacencyIn, adjacencyOut, faceRemap,
                vertexRemap], thread);
            if (optimized !== D3D_OK)
            {
                await method(thread, copy.pointer, UNKNOWN_RELEASE, []);
                guest.setPtr(out, 0);
            }
            return optimized;
        }, (_, [flags, , , , vertexRemap, out])=>{
            for (const at of [vertexRemap, out])
            {
                if (wholeAddress(at) !== 0)
                {
                    guest.setPtr(at, 0);
                }
            }
            return wholeAddress(out) === 0 || badFlags(flags);
        }),
        /**
         * HRESULT OptimizeInplace(DWORD Flags, const DWORD *pAdjacencyIn,
         *     DWORD *pAdjacencyOut, DWORD *pFaceRemap, LPD3DXBUFFER *ppVertexRemap)
         *
         * A flag set with none of COMPACT, ATTRSORT, VERTEXCACHE and
         * STRIPREORDER, or both of the last two, is refused.
         */
        later('OptimizeInplace', 24, (state, args, thread)=>optimize(state, args, thread),
            (_, [flags, , , , vertexRemap])=>{
                if (wholeAddress(vertexRemap) !== 0)
                {
                    guest.setPtr(vertexRemap, 0);
                }
                return badFlags(flags);
            }),
        { sig: 'HRESULT SetAttributeTable(const D3DXATTRIBUTERANGE *pAttribTable, '
              + 'DWORD cAttribTableSize)',
        name: 'SetAttributeTable', invoke: (object, [table, size])=>{
            const count = size >>> 0;
            if (wholeAddress(table) === 0 && count > 0)
            {
                return D3DERR_INVALIDCALL;
            }
            object.state.table = Array.from({ length: count }, (_, i)=>{
                const at = table + i * 20;
                return { id: guest.u32(at), faceStart: guest.u32(at + 4),
                    faceCount: guest.u32(at + 8), vertexStart: guest.u32(at + 12),
                    vertexCount: guest.u32(at + 16) };
            });
            return D3D_OK;
        } },
    ];

    /** @type {import('../ole32/objects.js').ComInterfaceDescriptor} */
    const baseMesh = { id: IID_ID3DXBASEMESH, methods: BASE_METHODS };
    /** @type {import('../ole32/objects.js').ComInterfaceDescriptor} */
    const mesh = { id: IID_ID3DXMESH, methods: [...BASE_METHODS, ...MESH_METHODS] };

    /**
     * D3DXCreateMesh and D3DXCreateMeshFVF's work: checked at once, made once
     * the handler has returned.
     *
     * @param {number[]} args  NumFaces, NumVertices, Options, then as the call has them.
     * @param {import('./fvf.js').VertexElement[] | null} elements @param {number} fvf
     * @returns {number | Promise<number>}
     */
    const createMesh = ([faces, vertices, options, , device, out], elements, fvf)=>{
        if (wholeAddress(out) !== 0)
        {
            guest.setPtr(out, 0);
        }
        if (wholeAddress(out) === 0 || wholeAddress(device) === 0 || (faces >>> 0) === 0
            || (vertices >>> 0) === 0 || !elements || declVertexSize(elements, 0) === 0
            || (!(options & D3DXMESH_32BIT) && (vertices >>> 0) > 0x10000)
            || !host.callGuest || !host.heap || !host.vtables)
        {
            return D3DERR_INVALIDCALL;
        }
        const thread = host.currentThread?.();
        return Promise.resolve().then(()=>make({ device: wholeAddress(device), faces: faces >>> 0,
            vertices: vertices >>> 0, options: options >>> 0, elements, fvf }, thread))
            .then(made=>{
                if (made.answer === D3D_OK)
                {
                    guest.setPtr(out, made.pointer);
                }
                return made.answer;
            });
    };

    return {
        make, baseMesh, mesh, writeIndices, writeVertices,
        /** @param {number} address */
        meshAt: address=>byPointer.get(wholeAddress(address)) ?? null,
        exports: {
            D3DXCreateMesh: {
                sig: 'HRESULT D3DXCreateMesh(DWORD NumFaces, DWORD NumVertices, DWORD Options, '
                    + 'const D3DVERTEXELEMENT9 *pDeclaration, LPDIRECT3DDEVICE9 pD3DDevice, '
                    + 'LPD3DXMESH *ppMesh)',
                /** @param {number[]} args */
                handler: args=>{
                    const elements = wholeAddress(args[3]) === 0 ? null
                        : readDeclaration(guest, args[3]);
                    return createMesh(args, elements, elements ? fvfFromDeclarator(elements) ?? 0
                        : 0);
                },
            },
            D3DXCreateMeshFVF: {
                sig: 'HRESULT D3DXCreateMeshFVF(DWORD NumFaces, DWORD NumVertices, '
                    + 'DWORD Options, DWORD FVF, LPDIRECT3DDEVICE9 pD3DDevice, '
                    + 'LPD3DXMESH *ppMesh)',
                /** @param {number[]} args */
                handler: args=>createMesh(args, declaratorFromFvf(args[3] >>> 0), args[3] >>> 0),
            },
        },
    };
}
