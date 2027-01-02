/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMeshObjects, vertexConverter } from './mesh-object.js';
import { createMeshFunctions } from './mesh.js';
import { adjacencyFromPointReps, pointRepsFromPositions } from './mesh-topology.js';
import { withMeshWork } from './mesh-work.js';
import { declarationBytes, declaratorFromFvf } from './fvf.js';
import { trackedRun } from '../../../system/byte-range.fixture.js';
import { deviceRig } from './device.fixture.js';
import { liesIn } from '../../../system/buffer-now.js';

const D3DERR_INVALIDCALL = 0x8876086c;
const NO = 0xffffffff;
const XYZ_NORMAL = 0x12;
const MANAGED = 0x220;
const ATTRSORT = 0x02000000;
const COMPACT = 0x01000000;

/** ID3DXMesh's slots, as a program calls them. */
const SLOT = { DrawSubset: 3, GetNumFaces: 4, GetNumVertices: 5, GetFVF: 6, GetDeclaration: 7,
    GetNumBytesPerVertex: 8, GetOptions: 9, GetDevice: 10, CloneMeshFVF: 11, CloneMesh: 12,
    GetVertexBuffer: 13, GetIndexBuffer: 14, LockVertexBuffer: 15, UnlockVertexBuffer: 16,
    LockIndexBuffer: 17, UnlockIndexBuffer: 18, GetAttributeTable: 19,
    ConvertPointRepsToAdjacency: 20, ConvertAdjacencyToPointReps: 21, GenerateAdjacency: 22,
    UpdateSemantics: 23, LockAttributeBuffer: 24, UnlockAttributeBuffer: 25, Optimize: 26,
    OptimizeInplace: 27, SetAttributeTable: 28 };

/** @param {4 | 8} [pointerSize] */
function setup(pointerSize = 4){
    const r = deviceRig({ pointerSize });
    /** @type {Uint8Array[]} */
    const given = [];
    const meshes = createMeshObjects(r.host, { giveBuffer: (out, bytes)=>{
        given.push(bytes.slice());
        r.view.setUint32(out, 0xb0f0 + given.length, true);
        return 0;
    } });
    const out = r.heap.allocate(64);
    /** @param {number} at @param {number} count */
    const words = (at, count)=>Array.from({ length: count }, (_, i)=>
        r.view.getUint32(at + i * 4, true));
    /**
     * A mesh of the program's making, through D3DXCreateMeshFVF.
     *
     * @param {number} faces @param {number} vertices
     * @param {number} [options] @param {number} [fvf]
     */
    const make = async(faces, vertices, options = MANAGED, fvf = XYZ_NORMAL)=>{
        assert.equal(await r.call(meshes.exports.D3DXCreateMeshFVF, [faces, vertices, options,
            fvf, r.device, out]), 0);
        return r.view.getUint32(out, true);
    };
    /** A method of a mesh, through its vtable. @param {number} mesh @param {string} name */
    const call = (mesh, name, /** @type {number[]} */ rest = [])=>r.method(mesh,
        /** @type {any} */ (SLOT)[name], rest);
    /**
     * Vertices of a position and a normal, the indices and the attributes,
     * written through the mesh's own locks.
     *
     * @param {number} mesh @param {number[][]} positions @param {number[]} indices
     * @param {number[]} [attributes]
     */
    const fill = async(mesh, positions, indices, attributes = [])=>{
        const at = r.heap.allocate(4);
        assert.equal(await call(mesh, 'LockVertexBuffer', [0, at]), 0);
        positions.forEach((p, i)=>r.putFloats(r.view.getUint32(at, true) + i * 24, [...p,
            9, 9, 9]));
        await call(mesh, 'UnlockVertexBuffer');
        assert.equal(await call(mesh, 'LockIndexBuffer', [0, at]), 0);
        indices.forEach((index, i)=>r.view.setUint16(r.view.getUint32(at, true) + i * 2, index,
            true));
        await call(mesh, 'UnlockIndexBuffer');
        assert.equal(await call(mesh, 'LockAttributeBuffer', [0, at]), 0);
        attributes.forEach((a, i)=>r.view.setUint32(r.view.getUint32(at, true) + i * 4, a, true));
        await call(mesh, 'UnlockAttributeBuffer');
    };
    /** A mesh's vertex buffer's bytes as floats, `stride` bytes a vertex. */
    const vertexFloats = (/** @type {number} */ mesh, /** @type {number} */ count)=>{
        const state = /** @type {any} */ (meshes.meshAt(mesh)).state;
        return r.floats(r.objects.get(state.vb).data, count);
    };
    /** @param {number} mesh @param {number} count */
    const indicesOf = (mesh, count)=>{
        const state = /** @type {any} */ (meshes.meshAt(mesh)).state;
        const data = r.objects.get(state.ib).data;
        return Array.from({ length: count }, (_, i)=>(state.options & 1
            ? r.view.getUint32(data + i * 4, true) : r.view.getUint16(data + i * 2, true)));
    };
    return { r, meshes, given, out, words, make, call, fill, vertexFloats, indicesOf };
}

/** Two quads, one at z = 0 and one at z = 5, each two faces of its own four vertices. */
const QUADS = [[0, 0, 0], [0, 1, 0], [1, 0, 0], [1, 1, 0], [0, 0, 5], [0, 1, 5], [1, 0, 5],
    [1, 1, 5]];
const QUAD_FACES = [0, 1, 2, 4, 5, 6, 2, 1, 3, 6, 5, 7];

test('D3DXCreateMeshFVF makes the buffers and the declaration on the program\'s device, and the'
    + ' mesh answers what it is', async()=>{
    const { r, meshes, out, words, make, call } = setup();
    const mesh = await make(2, 4);
    assert.ok(r.published(mesh), 'an object published');
    const made = r.calls.filter(c=>c[0].startsWith('Create')).map(c=>c.slice(0, 5));
    assert.deepEqual(made, [['CreateVertexBuffer', 96, 0, XYZ_NORMAL, 1],
        ['CreateIndexBuffer', 12, 0, 101, 1], made[2]]);
    assert.equal(made[2][0], 'CreateVertexDeclaration');
    assert.deepEqual(await Promise.all(['GetNumFaces', 'GetNumVertices', 'GetFVF',
        'GetNumBytesPerVertex', 'GetOptions'].map(name=>call(mesh, name))),
    [2, 4, XYZ_NORMAL, 24, MANAGED]);
    assert.equal(await call(mesh, 'GetDeclaration', [out]), 0);
    assert.deepEqual([...r.memory.subarray(out, out + 24)],
        [...declarationBytes(/** @type {any} */ (declaratorFromFvf(XYZ_NORMAL)))]);
    assert.equal(await call(mesh, 'GetDevice', [out]), 0);
    assert.equal(r.view.getUint32(out, true), r.device);
    assert.equal(r.objects.get(r.device).refs, 3, 'the mesh\'s reference and the caller\'s');
    assert.equal(await call(mesh, 'GetAttributeTable', [0, out]), 0);
    assert.deepEqual(words(out, 1), [0], 'no attribute table yet');

    const fns = meshes.exports;
    for (const [args, why] of /** @type {[number[], string][]} */ ([
        [[0, 4, MANAGED, XYZ_NORMAL, r.device, out], 'no faces'],
        [[2, 0, MANAGED, XYZ_NORMAL, r.device, out], 'no vertices'],
        [[2, 4, MANAGED, 0xe, r.device, out], 'an FVF with no declaration'],
        [[2, 70000, MANAGED, XYZ_NORMAL, r.device, out], 'more vertices than 16 bits reach'],
        [[2, 4, MANAGED, XYZ_NORMAL, 0, out], 'no device']]))
    {
        r.view.setUint32(out, 0xdead, true);
        assert.equal(r.call(fns.D3DXCreateMeshFVF, args), D3DERR_INVALIDCALL, why);
        assert.equal(r.view.getUint32(out, true), 0, `${why}: the mesh left null`);
    }
    assert.equal(await r.call(fns.D3DXCreateMeshFVF, [2, 70000, MANAGED | 1, XYZ_NORMAL,
        r.device, out]), 0, '32-bit indices reach them');

    // A declaration with a tangent is no FVF.
    const declaration = r.heap.allocate(64);
    const elements = /** @type {any[]} */ (declaratorFromFvf(XYZ_NORMAL));
    r.memory.set(declarationBytes([...elements, { stream: 0, offset: 24, type: 2, method: 0,
        usage: 6, usageIndex: 0 }]), declaration);
    assert.equal(await r.call(fns.D3DXCreateMesh, [1, 3, 0, declaration, r.device, out]), 0);
    const declared = r.view.getUint32(out, true);
    assert.deepEqual([await call(declared, 'GetFVF'), await call(declared,
        'GetNumBytesPerVertex')], [0, 36]);
    assert.equal(await r.call(fns.D3DXCreateMesh, [1, 3, 0, 0, r.device, out]),
        D3DERR_INVALIDCALL);
});

test('DrawSubset draws the subset\'s faces: the attribute buffer\'s runs, then the table',
    async()=>{
        const { r, out, words, make, call, fill } = setup();
        const mesh = await make(4, 8);
        await fill(mesh, QUADS, QUAD_FACES, [1, 0, 1, 0]);
        const state = r.published(mesh).state;
        r.calls.length = 0;
        assert.equal(await call(mesh, 'DrawSubset', [1]), 0);
        assert.deepEqual(r.calls, [['SetVertexDeclaration', state.declared],
            ['SetStreamSource', 0, state.vb, 0, 24], ['SetIndices', state.ib],
            ['DrawIndexedPrimitive', 4, 0, 0, 8, 0, 1],
            ['DrawIndexedPrimitive', 4, 0, 0, 8, 6, 1]]);
        r.calls.length = 0;
        assert.equal(await call(mesh, 'DrawSubset', [7]), 0);
        assert.deepEqual(r.calls, [], 'a subset of no faces draws nothing');

        const table = r.heap.allocate(20);
        [1, 0, 4, 0, 8].forEach((v, i)=>r.view.setUint32(table + i * 4, v, true));
        assert.equal(await call(mesh, 'SetAttributeTable', [table, 1]), 0);
        assert.equal(await call(mesh, 'GetAttributeTable', [out, out + 20]), 0);
        assert.deepEqual(words(out, 6), [1, 0, 4, 0, 8, 1]);
        await call(mesh, 'DrawSubset', [1]);
        assert.deepEqual(r.calls.at(-1), ['DrawIndexedPrimitive', 4, 0, 0, 8, 0, 4]);
        assert.equal(await call(mesh, 'SetAttributeTable', [0, 1]), D3DERR_INVALIDCALL);
    });

test('OptimizeInplace with ATTRSORT sorts the faces by attribute, the vertices as the faces'
    + ' first use them, and builds the attribute table', async()=>{
    const { r, given, out, words, make, call, fill, vertexFloats, indicesOf } = setup();
    const run = await trackedRun();
    Object.assign(r.host.guest, { run });
    const { snapshot } = r.host.guest;
    /** @type {number[]} */
    const reads = [];
    r.host.guest.snapshot = (at, length, into)=>{
        assert.ok(into && liesIn(into, run.memory));
        reads.push(length);
        return snapshot(at, length, into);
    };
    const mesh = await make(4, 8);
    await fill(mesh, QUADS, QUAD_FACES, [1, 0, 1, 0]);
    const adjacency = r.heap.allocate(48);
    const remap = r.heap.allocate(16);
    assert.equal(await call(mesh, 'OptimizeInplace', [ATTRSORT, 0, adjacency, remap, out]), 0);
    assert.deepEqual(reads, [24, 8 * 24]);
    run.close();
    assert.deepEqual(words(remap, 4), [1, 3, 0, 2], 'each new face\'s old number');
    assert.deepEqual([...new Uint32Array(given[0].buffer)], [4, 5, 6, 7, 0, 1, 2, 3],
        'each new vertex\'s old number, in a buffer');
    assert.deepEqual(indicesOf(mesh, 12), [0, 1, 2, 2, 1, 3, 4, 5, 6, 6, 5, 7]);
    assert.deepEqual(vertexFloats(mesh, 6 * 5).filter((_, i)=>i % 6 === 2), [5, 5, 5, 5, 0],
        'the quad at z = 5 first');
    assert.deepEqual(words(adjacency, 12), [NO, 1, NO, 0, NO, NO, NO, 3, NO, 2, NO, NO],
        'from the positions, there being no adjacency given');
    assert.equal(await call(mesh, 'GetAttributeTable', [out, out + 40]), 0);
    assert.deepEqual(words(out, 11), [0, 0, 2, 0, 4, 1, 2, 2, 4, 4, 2]);
    assert.equal(await call(mesh, 'LockAttributeBuffer', [0, out]), 0);
    assert.deepEqual(words(r.view.getUint32(out, true), 4), [0, 0, 1, 1]);
    r.calls.length = 0;
    await call(mesh, 'DrawSubset', [1]);
    assert.deepEqual(r.calls.at(-1), ['DrawIndexedPrimitive', 4, 0, 4, 4, 6, 2]);

    assert.equal(await call(mesh, 'OptimizeInplace', [0, 0, 0, 0, 0]), D3DERR_INVALIDCALL,
        'no optimisation named');
    assert.equal(await call(mesh, 'OptimizeInplace', [0x0c000000, 0, 0, 0, 0]),
        D3DERR_INVALIDCALL, 'VERTEXCACHE and STRIPREORDER both');
});

test('mesh attribute tables preserve complete records across scratch boundaries', async()=>{
    const { r, make, call, out } = setup();
    const mesh = await make(2, 4);
    const count = 3279;
    const length = count * 20;
    const source = r.heap.allocate(length);
    const target = r.heap.allocate(length + 4);
    for (let i = 0; i < length; i += 4)
    {
        r.view.setUint32(source + i, 0x80000000 + i, true);
    }
    r.view.setUint32(target + length, 123, true);
    assert.equal(await call(mesh, 'SetAttributeTable', [source, count]), 0);
    assert.equal(await call(mesh, 'GetAttributeTable', [target, out]), 0);
    assert.equal(r.view.getUint32(out, true), count);
    assert.deepEqual(r.memory.subarray(target, target + length),
        r.memory.subarray(source, source + length));
    assert.equal(r.view.getUint32(target + length, true), 123);
});

test('mesh index writes respect typed subranges and convert across a scratch boundary', async()=>{
    const { r, meshes, make, indicesOf } = setup();
    const count = 32769;
    for (const wide of [0, 1])
    {
        const mesh = await make(count / 3, 3, MANAGED | wide);
        const state = /** @type {any} */ (meshes.meshAt(mesh)).state;
        const Index = wide ? Uint32Array : Uint16Array;
        const indices = new Index(count + 2).fill(7);
        indices[1] = 1;
        indices[count] = wide ? 65537 : 2;
        assert.equal(await meshes.writeIndices(state, indices.subarray(1, count + 1),
            r.caller), 0);
        const stored = indicesOf(mesh, count);
        assert.equal(stored[0], 1);
        assert.equal(stored[count - 1], indices[count]);
        const other = wide ? new Uint16Array(count) : new Uint32Array(count);
        other[count - 1] = 2;
        assert.equal(await meshes.writeIndices(state, other, r.caller), 0);
        assert.equal(indicesOf(mesh, count)[count - 1], 2);
    }
});

test('32-bit dense remap keeps first appearances, then unused vertices in order', async()=>{
    for (const flags of [ATTRSORT, ATTRSORT | COMPACT])
    {
        const { r, out, given, make, call, indicesOf } = setup();
        const mesh = await make(2, 6, MANAGED | 1);
        assert.equal(await call(mesh, 'LockIndexBuffer', [0, out]), 0);
        const base = r.view.getUint32(out, true);
        [4, 1, 3, 3, 1, 4].forEach((v, i)=>r.view.setUint32(base + 4 * i, v, true));
        await call(mesh, 'UnlockIndexBuffer');
        assert.equal(await call(mesh, 'OptimizeInplace', [flags, 0, 0, 0, out]), 0);
        assert.deepEqual(indicesOf(mesh, 6), [0, 1, 2, 2, 1, 0]);
        assert.deepEqual([...new Uint32Array(given[0].buffer)],
            flags & COMPACT ? [4, 1, 3] : [4, 1, 3, 0, 2, 5]);
    }
});

test('IGNOREVERTS sorts faces without renumbering vertices', async()=>{
    const { make, fill, call, indicesOf } = setup();
    const mesh = await make(4, 8);
    await fill(mesh, QUADS, QUAD_FACES, [1, 0, 1, 0]);
    const IGNOREVERTS = 0x10000000;
    assert.equal(await call(mesh, 'OptimizeInplace', [ATTRSORT | IGNOREVERTS, 0, 0, 0, 0]), 0);
    assert.deepEqual(indicesOf(mesh, 12), [4, 5, 6, 6, 5, 7, 0, 1, 2, 2, 1, 3]);
});

test('COMPACT keeps face order and attributes with an aliased adjacency', async()=>{
    const { r, out, words, make, call, fill } = setup();
    const mesh = await make(2, 4);
    await fill(mesh, [], [2, 0, 3, 3, 0, 2], [22, 11]);
    const odd = out + 1;
    [1, NO, 20, NO, 0, NO].forEach((v, i)=>r.view.setUint32(odd + i * 4, v, true));
    assert.equal(await call(mesh, 'OptimizeInplace', [COMPACT, odd, odd, out + 28, 0]), 0);
    assert.deepEqual(words(odd, 6), [1, NO, NO, NO, 0, NO]);
    assert.deepEqual(words(out + 28, 2), [0, 1]);
    assert.equal(await call(mesh, 'LockAttributeBuffer', [0, out]), 0);
    assert.deepEqual(words(words(out, 1)[0], 2), [22, 11]);
    await call(mesh, 'UnlockAttributeBuffer');
});

test('COMPACT shares the adjacency read and zeroes the old tail beyond the first band', async()=>{
    const { r, meshes, make, call, fill, vertexFloats } = setup();
    const mesh = await make(2, 3000);
    const state = /** @type {any} */ (meshes.meshAt(mesh)).state;
    const start = r.objects.get(state.vb).data;
    r.memory.fill(0x55, start, start + 3000 * 24);
    await fill(mesh, QUADS, [4, 5, 6, 6, 5, 7]);
    const snapshot = r.host.guest.snapshot;
    let reads = 0;
    r.host.guest.snapshot = (address, length, into)=>{
        if (address === start)
        {
            reads++;
        }
        return snapshot(address, length, into);
    };
    const adjacency = r.heap.allocate(24);
    assert.equal(await call(mesh, 'OptimizeInplace', [COMPACT, 0, adjacency, 0, 0]), 0);
    assert.equal(reads, 1);
    assert.equal(await call(mesh, 'GetNumVertices'), 4);
    assert.deepEqual(vertexFloats(mesh, 6), [0, 0, 5, 9, 9, 9]);
    assert.ok(r.memory.subarray(start + 4 * 24, start + 3000 * 24).every(b=>b === 0));
});

test('COMPACT drops the vertices no face uses; Optimize does it all on a copy', async()=>{
    const { r, given, out, make, call, fill, indicesOf } = setup();
    const mesh = await make(2, 8);
    // Only the second quad is drawn.
    await fill(mesh, QUADS, [4, 5, 6, 6, 5, 7], [0, 0]);
    const adjacencyIn = r.heap.allocate(24);
    [NO, 1, NO, 0, NO, NO].forEach((v, i)=>r.view.setUint32(adjacencyIn + i * 4, v, true));
    const adjacencyOut = r.heap.allocate(24);
    assert.equal(await call(mesh, 'Optimize', [COMPACT | ATTRSORT | MANAGED, adjacencyIn,
        adjacencyOut, 0, out + 4, out]), 0);
    const copy = r.view.getUint32(out, true);
    assert.notEqual(copy, mesh);
    assert.equal(await call(copy, 'GetNumVertices'), 4);
    assert.equal(await call(mesh, 'GetNumVertices'), 8, 'the original as it was');
    assert.deepEqual(indicesOf(copy, 6), [0, 1, 2, 2, 1, 3]);
    assert.deepEqual([...new Uint32Array(given[0].buffer)], [4, 5, 6, 7]);
    assert.deepEqual(Array.from({ length: 6 }, (_, i)=>r.view.getUint32(adjacencyOut + i * 4,
        true)), [NO, 1, NO, 0, NO, NO]);
    assert.equal(r.view.getUint32(out + 4, true), 0xb0f1);
});

test('D3DXComputeNormals reaches a mesh of D3DX\'s own through its vtable, as a program\'s',
    async()=>{
        const { r, make, fill, vertexFloats } = setup();
        const mesh = await make(2, 4);
        await fill(mesh, QUADS.slice(0, 4), QUAD_FACES.slice(6).map(i=>i % 4).slice(0, 3)
            .concat([0, 1, 2]));
        const normals = createMeshFunctions(r.host);
        assert.equal(await r.call(normals.D3DXComputeNormals, [mesh, 0]), 0);
        const floats = vertexFloats(mesh, 24);
        for (let v = 0; v < 4; v++)
        {
            assert.deepEqual(floats.slice(v * 6 + 3, v * 6 + 6), [0, 0, -1], `vertex ${v}`);
        }
    });

test('a clone converts each vertex to its declaration and keeps the faces and attributes',
    async()=>{
        const { r, meshes, out, make, call, fill, vertexFloats, indicesOf, words } = setup();
        const mesh = await make(2, 4);
        await fill(mesh, QUADS.slice(0, 4), [0, 1, 2, 2, 1, 3], [3, 4]);
        // XYZW | NORMAL | TEX1, 32-bit indices.
        assert.equal(await call(mesh, 'CloneMeshFVF', [MANAGED | 1, 0x4112, r.device, out]), 0);
        const copy = r.view.getUint32(out, true);
        assert.deepEqual([await call(copy, 'GetNumBytesPerVertex'), await call(copy, 'GetOptions'),
            await call(copy, 'GetFVF')], [36, MANAGED | 1, 0x4112]);
        assert.deepEqual(vertexFloats(copy, 9 * 2), [0, 0, 0, 1, 9, 9, 9, 0, 0,
            0, 1, 0, 1, 9, 9, 9, 0, 0], 'w 1, the normal kept, the texture coordinates 0');
        assert.deepEqual(indicesOf(copy, 6), [0, 1, 2, 2, 1, 3]);
        assert.equal(await call(copy, 'LockAttributeBuffer', [0, out]), 0);
        assert.deepEqual(words(r.view.getUint32(out, true), 2), [3, 4]);

        const declaration = r.heap.allocate(64);
        r.memory.set(declarationBytes([{ stream: 0, offset: 0, type: 2, method: 0, usage: 0,
            usageIndex: 0 }]), declaration);
        assert.equal(await call(mesh, 'CloneMesh', [0, declaration, r.device, out]), 0);
        const positions = meshes.meshAt(r.view.getUint32(out, true));
        assert.equal(positions?.state.stride, 12);
        assert.equal(await call(mesh, 'CloneMeshFVF', [0, 0xe, r.device, out]),
            D3DERR_INVALIDCALL);
        assert.equal(r.view.getUint32(out, true), 0);

        const convert = vertexConverter(/** @type {any} */ (declaratorFromFvf(0x42)),
            /** @type {any} */ ([{ stream: 0, offset: 0, type: 3, method: 0, usage: 10,
                usageIndex: 0 }]));
        const from = new DataView(Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
            51, 102, 255, 0).buffer);
        const to = new DataView(new ArrayBuffer(16));
        convert(from, to);
        assert.deepEqual([0, 1, 2, 3].map(k=>to.getFloat32(k * 4, true)),
            [1, 0.4, 0.2, 0].map(Math.fround),
            'a colour, B G R A in memory, as R G B A floats');
    });

test('a vertex element widened, FLOAT3 to FLOAT4, keeps a NaN\'s bits', ()=>{
    const element = (/** @type {number} */ type)=>/** @type {any} */ ([{ stream: 0, offset: 0,
        type, method: 0, usage: 5, usageIndex: 0 }]);
    const bits = new Uint32Array([0x7f812345, 0xff800001, 0xffffffff]);
    const to = new DataView(new ArrayBuffer(16));
    vertexConverter(element(2), element(3))(new DataView(bits.buffer), to);
    assert.deepEqual([0, 1, 2, 3].map(k=>to.getUint32(k * 4, true)), [...bits, 0x3f800000]);
});

test('a mesh clone converts whole vertices and clears gaps across reused chunks', async()=>{
    const { r, meshes, out, make, call } = setup();
    const count = 1900;
    const mesh = await make(1, count);
    const state = /** @type {any} */ (meshes.meshAt(mesh)).state;
    const start = r.objects.get(state.vb).data;
    for (let i = 0; i < count; i++)
    {
        r.putFloats(start + i * 24, [i, 1, 2, 3, 4, 5]);
    }
    const original = r.host.guest.writeInto;
    let bands = 0;
    r.host.guest.writeInto = (address, length, fill, unit)=>original(address, length,
        (chunk, offset)=>{
            if (length === 1820 * 36 || length === (count - 1820) * 36)
            {
                assert.equal(chunk.length % 36, 0);
                chunk.fill(0xcc);
                bands++;
            }
            fill(chunk, offset);
        }, unit);
    assert.equal(await call(mesh, 'CloneMeshFVF', [MANAGED, 0x4112, r.device, out]), 0);
    const copy = /** @type {any} */ (meshes.meshAt(r.view.getUint32(out, true))).state;
    const target = r.objects.get(copy.vb).data;
    assert.equal(bands, 2);
    for (const i of [0, 1819, 1820, count - 1])
    {
        assert.deepEqual(r.floats(target + i * 36, 9), [i, 1, 2, 1, 3, 4, 5, 0, 0]);
    }
});

test('adjacency chooses the first other face across reversed edges with repeated points', ()=>{
    const indices = Uint32Array.of(0, 1, 2, 1, 0, 3, 1, 0, 4, 0, 1, 0);
    const adjacent = adjacencyFromPointReps(indices, [0xffffffff, 7, 9, 20, 33]);
    assert.deepEqual([...adjacent], [1, NO, NO, 0, NO, NO, 0, NO, NO, 1, 0, NO]);
    assert.deepEqual([...adjacencyFromPointReps([0, 1, 0], [1, 2])], [NO, NO, NO]);
});

test('adjacency and point representatives, each from the other and from the positions',
    async()=>{
        const { r, out, words, make, call, fill } = setup();
        // A quad whose two faces have vertices of their own at the shared edge.
        const mesh = await make(2, 6);
        await fill(mesh, [[0, 0, 0], [0, 1, 0], [1, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0]],
            [0, 1, 2, 3, 4, 5]);
        const adjacency = r.heap.allocate(24);
        assert.equal(await call(mesh, 'GenerateAdjacency', [0, adjacency]), 0);
        assert.deepEqual(words(adjacency, 6), [NO, 1, NO, 0, NO, NO]);
        assert.equal(await call(mesh, 'ConvertAdjacencyToPointReps', [adjacency, out]), 0);
        assert.deepEqual(words(out, 6), [0, 1, 2, 2, 1, 5]);
        assert.equal(await call(mesh, 'ConvertPointRepsToAdjacency', [out, adjacency]), 0);
        assert.deepEqual(words(adjacency, 6), [NO, 1, NO, 0, NO, NO]);
        const odd = out + 1;
        assert.equal(await call(mesh, 'ConvertAdjacencyToPointReps', [adjacency, odd]), 0);
        assert.equal(await call(mesh, 'ConvertPointRepsToAdjacency', [odd, odd]), 0);
        assert.deepEqual(words(odd, 6), [NO, 1, NO, 0, NO, NO]);
        assert.equal(await call(mesh, 'ConvertAdjacencyToPointReps', [odd, odd]), 0);
        assert.deepEqual(words(odd, 6), [0, 1, 2, 2, 1, 5]);
        assert.equal(await call(mesh, 'ConvertPointRepsToAdjacency', [0, adjacency]), 0);
        assert.deepEqual(words(adjacency, 6), new Array(6).fill(NO), 'every vertex its own point');
        assert.equal(await call(mesh, 'ConvertAdjacencyToPointReps', [0, out]),
            D3DERR_INVALIDCALL);
        assert.equal(await call(mesh, 'GenerateAdjacency', [0xbf800000, adjacency]),
            D3DERR_INVALIDCALL, 'a negative epsilon');
    });

test('the last Release lets go of the buffers, the declaration and the device', async()=>{
    const { r, out, make, call } = setup();
    const mesh = await make(1, 3);
    const state = r.published(mesh).state;
    assert.equal(await call(mesh, 'GetVertexBuffer', [out]), 0);
    assert.equal(r.view.getUint32(out, true), state.vb);
    await r.method(state.vb, 2, []);
    const device = r.objects.get(r.device).refs;
    assert.equal(await r.method(mesh, 2, []), 0);
    assert.equal(r.published(mesh).destroyed, true);
    for (const held of [state.vb, state.ib, state.declared])
    {
        assert.equal(r.objects.get(held).refs, 0, 'released');
    }
    assert.equal(r.objects.get(r.device).refs, device - 1);
});

test('UpdateSemantics reads the same vertices another way, and refuses a wider declaration',
    async()=>{
        const { r, out, make, call } = setup();
        const mesh = await make(1, 3);
        const declaration = r.heap.allocate(64);
        const elements = /** @type {any[]} */ (declaratorFromFvf(XYZ_NORMAL));
        r.memory.set(declarationBytes([elements[0], { ...elements[1], usage: 7 }]), declaration);
        assert.equal(await call(mesh, 'UpdateSemantics', [declaration]), 0);
        assert.equal(await call(mesh, 'GetFVF'), 0, 'a binormal is no FVF');
        assert.equal(await call(mesh, 'GetDeclaration', [out]), 0);
        assert.equal(r.memory[out + 8 + 6], 7);
        r.memory.set(declarationBytes([elements[0], { ...elements[1], offset: 16 }]),
            declaration);
        assert.equal(await call(mesh, 'UpdateSemantics', [declaration]), D3DERR_INVALIDCALL);
    });

test('64-bit mesh locks preserve high addresses and stop when GenerateAdjacency cannot lock',
    async()=>{
        const { r, meshes, out, make, call } = setup(8);
        const run = await trackedRun();
        const guest = r.host.guest;
        Object.assign(guest, { run });
        r.memory.fill(0xcc, out, out + 16);
        const mesh = await make(1, 3);
        assert.equal(guest.ptr(out), mesh);
        const { state } = /** @type {any} */ (meshes.meshAt(mesh));
        const high = 0x100000000;
        const { callGuest } = r.host;
        const { snapshot } = guest;
        const allocate = r.heap.allocate;
        let size = 0;
        r.heap.allocate = bytes=>{
            size = bytes;
            return allocate(bytes);
        };
        let refuse = 0;
        /** @type {number[]} */
        const locks = [];
        /** @type {number[]} */
        const unlocks = [];
        r.host.callGuest = async request=>{
            const { entry, args } = request;
            if (args[0] === state.ib || args[0] === state.vb)
            {
                if (entry === guest.method(args[0], 11))
                {
                    assert.equal(size, 8);
                    locks.push(args[0]);
                    if (refuse === args[0])
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    guest.setPtr(args[3], high + r.objects.get(args[0]).data);
                    return 0;
                }
                if (entry === guest.method(args[0], 12))
                {
                    unlocks.push(args[0]);
                }
            }
            return callGuest(request);
        };
        guest.snapshot = (address, length, into)=>{
            assert.ok(address >= high);
            return snapshot(address - high, length, into);
        };
        assert.equal(await call(mesh, 'GenerateAdjacency', [0, out]), 0);
        assert.deepEqual(locks, [state.ib, state.vb]);
        assert.deepEqual(unlocks, locks);
        locks.length = unlocks.length = 0;
        refuse = state.ib;
        assert.equal(await call(mesh, 'GenerateAdjacency', [0, out]), D3DERR_INVALIDCALL);
        assert.deepEqual(locks, [state.ib]);
        assert.deepEqual(unlocks, []);
        locks.length = 0;
        refuse = state.vb;
        assert.equal(await call(mesh, 'GenerateAdjacency', [0, out]), D3DERR_INVALIDCALL);
        assert.deepEqual(locks, [state.ib, state.vb]);
        assert.deepEqual(unlocks, [state.ib]);
        run.close();
    });

test('topology keeps only results through later calls and merges transitively at tolerance',
    async()=>{
        const { r } = setup();
        const run = await trackedRun();
        Object.assign(r.host.guest, { run });
        const points = [[0, 2, 0], [1, 0, 0], [0, 2, 0], [0, 1, 0], [0, 2, 0], [0, 0, 0]];
        assert.equal(await withMeshWork(r.host.guest, async work=>{
            const exact = pointRepsFromPositions(points, 0, work);
            assert.deepEqual([...exact], [0, 1, 0, 3, 0, 5]);
            assert.ok(liesIn(exact, run.memory));
            assert.equal(run.count(), 1);
            const near = pointRepsFromPositions({ length: points.length,
                get: (i, axis)=>points[i][axis] }, 1, work);
            assert.deepEqual([...near], [0, 0, 0, 0, 0, 0]);
            const adjacent = adjacencyFromPointReps([0, 1, 3, 1, 2, 5], exact, work);
            assert.deepEqual([...adjacent], [1, NO, NO, 0, NO, NO]);
            assert.ok(liesIn(adjacent, run.memory));
            assert.equal(run.count(), 3);
            return 0;
        }), 0);
        run.close();
    });
