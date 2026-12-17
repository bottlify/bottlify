/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A mesh's topology as D3DX describes it, over vertex and index data: adjacency
 * (three DWORDs a face, each the face across that edge -- the edge from the
 * face's corner k to corner k + 1 -- or 0xFFFFFFFF), point representatives
 * (each vertex's lowest-numbered vertex at the same point), and the faces
 * sorted by attribute with the attribute table that describes them.
 */

export const NO_FACE = 0xffffffff;

/** @typedef {import('./mesh-work.js').MeshWork} MeshWork */
/** @typedef {{ length: number, get: (i: number, axis: number) => number }} Positions */

/** @param {number} count @param {MeshWork} [work] */
const wordsOf = (count, work)=>work ? work.words(count) : new Uint32Array(count);

/** @param {number} count @param {MeshWork} [work] */
function sequence(count, work){
    const values = wordsOf(count, work);
    for (let i = 0; i < count; i++)
    {
        values[i] = i;
    }
    return values;
}

/**
 * A union of vertices that are one point, each set named by its lowest member.
 *
 * @param {number} count @param {MeshWork} [work]
 */
function unions(count, work){
    const parent = sequence(count, work);
    /** @param {number} v */
    const find = v=>{
        let root = v;
        while (parent[root] !== root)
        {
            root = parent[root];
        }
        while (parent[v] !== root)
        {
            const next = parent[v];
            parent[v] = root;
            v = next;
        }
        return root;
    };
    return {
        find,
        /** @param {number} a @param {number} b */
        join: (a, b)=>{
            const x = find(a);
            const y = find(b);
            if (x !== y)
            {
                parent[Math.max(x, y)] = Math.min(x, y);
            }
        },
        reps: ()=>{
            for (let i = 0; i < count; i++)
            {
                parent[i] = find(i);
            }
            return parent;
        },
    };
}

/** @typedef {ArrayLike<number> | import('../../../system/port.js').GuestFields} Words */

/** @param {Words} words @param {number} i */
export function wordAt(words, i){
    return 'getUint32' in words ? words.getUint32(i * 4, true) : words[i];
}

/**
 * The point representatives an adjacency implies: across every edge two
 * faces share, the vertices at each end are one point.
 *
 * @param {ArrayLike<number>} indices  Three a face. @param {Words} adjacency
 * @param {number} vertices @param {MeshWork} [work]
 * @returns {Uint32Array}
 */
export function pointRepsFromAdjacency(indices, adjacency, vertices, work){
    const set = unions(vertices, work);
    const faces = Math.floor(indices.length / 3);
    for (let face = 0; face < faces; face++)
    {
        for (let edge = 0; edge < 3; edge++)
        {
            const other = wordAt(adjacency, face * 3 + edge);
            if (other === NO_FACE || other >= faces)
            {
                continue;
            }
            let back = 0;
            while (back < 3 && wordAt(adjacency, other * 3 + back) !== face)
            {
                back++;
            }
            if (back === 3)
            {
                continue;
            }
            // The shared edge runs the other way round in the neighbour.
            const a = indices[face * 3 + edge];
            const b = indices[face * 3 + (edge + 1) % 3];
            set.join(a, indices[other * 3 + (back + 1) % 3]);
            set.join(b, indices[other * 3 + back]);
        }
    }
    return set.reps();
}

/** The next corner of the same triangle. @param {number} i */
const following = i=>i % 3 === 2 ? i - 2 : i + 1;

/** @param {number} a @param {number} b */
function edgeHash(a, b){
    const key = Math.imul(a, 0x9e3779b1) ^ Math.imul(b, 0x85ebca77);
    return (key ^ (key >>> 16)) >>> 0;
}

/**
 * The adjacency point representatives imply: two faces are adjacent across
 * an edge whose ends are the same two points, the other way round; the
 * first such face, where more than two share it.
 *
 * @param {ArrayLike<number>} indices
 * @param {Words | number} reps  A vertex count denotes the identity mapping.
 * @param {MeshWork} [work]
 * @returns {Uint32Array}
 */
export function adjacencyFromPointReps(indices, reps, work){
    /** @param {number} vertex */
    const representative = vertex=>typeof reps === 'number'
        ? (vertex < reps ? vertex : undefined)
        : 'getUint32' in reps && vertex >= reps.byteLength / 4 ? undefined
            : wordAt(reps, vertex);
    const count = Math.floor(indices.length / 3) * 3;
    // One link per edge and one head per bucket. Entries are edge offsets
    // plus one, leaving zero for an empty bucket. Inserting in reverse puts
    // the lowest face first, including on edges shared by several faces.
    const adjacency = wordsOf(count, work).fill(NO_FACE);
    const mark = work?.storage.head ?? -1;
    const heads = wordsOf(count, work).fill(0);
    const next = wordsOf(count, work);
    for (let i = count - 1; i >= 0; i--)
    {
        const a = representative(indices[i]);
        const b = representative(indices[following(i)]);
        if (a === b || a === undefined || b === undefined)
        {
            continue;
        }
        const bucket = edgeHash(a, b) % count;
        next[i] = heads[bucket];
        heads[bucket] = i + 1;
    }
    for (let i = 0; i < count; i++)
    {
        const a = representative(indices[i]);
        const b = representative(indices[following(i)]);
        if (a === b || a === undefined || b === undefined)
        {
            continue;
        }
        const face = Math.floor(i / 3);
        for (let j = heads[edgeHash(b, a) % count] - 1; j >= 0; j = next[j] - 1)
        {
            const other = Math.floor(j / 3);
            if (other !== face && representative(indices[j]) === b
                && representative(indices[following(j)]) === a)
            {
                adjacency[i] = other;
                break;
            }
        }
    }
    work?.storage.rewind(mark);
    return adjacency;
}

/**
 * Point representatives by position: vertices within `epsilon` of each
 * other on every axis are one point.
 *
 * @param {number[][] | Positions} positions @param {number} epsilon
 * @param {MeshWork} [work]
 * @returns {Uint32Array}
 */
export function pointRepsFromPositions(positions, epsilon, work){
    const set = unions(positions.length, work);
    const mark = work?.storage.head ?? -1;
    /** @type {Positions['get']} */
    const get = Array.isArray(positions) ? (i, axis)=>positions[i][axis] : positions.get;
    const order = sequence(positions.length, work);
    // Exact matches are contiguous in this order, even for flat meshes
    // with an entire side at the same x coordinate.
    order.sort((a, b)=>get(a, 0) - get(b, 0)
        || get(a, 1) - get(b, 1) || get(a, 2) - get(b, 2) || a - b);
    for (let i = 0; i < order.length; i++)
    {
        const a = order[i];
        const x = get(a, 0);
        const y = get(a, 1);
        const z = get(a, 2);
        for (let j = i + 1; j < order.length && get(order[j], 0) - x <= epsilon; j++)
        {
            const b = order[j];
            if (Math.abs(get(b, 1) - y) <= epsilon && Math.abs(get(b, 2) - z) <= epsilon)
            {
                set.join(a, b);
            }
            if (epsilon === 0)
            {
                break;
            }
        }
    }
    work?.storage.rewind(mark);
    return set.reps();
}

/**
 * @typedef {Object} AttributeRange  D3DXATTRIBUTERANGE.
 * @property {number} id
 * @property {number} faceStart
 * @property {number} faceCount
 * @property {number} vertexStart
 * @property {number} vertexCount
 */

/**
 * The faces in attribute order, each attribute's faces in the order they
 * were: the new order as old face numbers.
 *
 * @param {Words} attributes @param {MeshWork} [work]
 */
export function attributeOrder(attributes, work){
    const count = 'getUint32' in attributes ? attributes.byteLength / 4 : attributes.length;
    const order = sequence(count, work);
    return order.sort((a, b)=>wordAt(attributes, a) - wordAt(attributes, b) || a - b);
}

/**
 * The attribute table of faces sorted by attribute: a range for each run of
 * one attribute, with the span of vertices its faces use.
 *
 * @param {ArrayLike<number>} attributes  In face order, sorted. @param {ArrayLike<number>} indices
 * @returns {AttributeRange[]}
 */
export function attributeTable(attributes, indices){
    /** @type {AttributeRange[]} */
    const table = [];
    for (let face = 0; face < attributes.length; face++)
    {
        const at = face * 3;
        const low = Math.min(indices[at], indices[at + 1], indices[at + 2]);
        const high = Math.max(indices[at], indices[at + 1], indices[at + 2]);
        const last = table.at(-1);
        if (last && last.id === attributes[face])
        {
            last.faceCount++;
            const end = Math.max(last.vertexStart + last.vertexCount, high + 1);
            last.vertexStart = Math.min(last.vertexStart, low);
            last.vertexCount = end - last.vertexStart;
        }
        else
        {
            table.push({ id: attributes[face], faceStart: face, faceCount: 1, vertexStart: low,
                vertexCount: high - low + 1 });
        }
    }
    return table;
}

/**
 * What is wrong with an adjacency, as D3DXValidMesh reports it: a
 * neighbour that is no face, a face that is its own neighbour, and a
 * neighbour that does not name the face back.
 *
 * @param {Words} adjacency @param {number} faces @param {string[]} [errors]
 * @returns {string[]}
 */
export function adjacencyErrors(adjacency, faces, errors = []){
    for (let face = 0; face < faces; face++)
    {
        for (let edge = 0; edge < 3; edge++)
        {
            const other = wordAt(adjacency, face * 3 + edge);
            if (other === NO_FACE)
            {
                continue;
            }
            if (other >= faces)
            {
                errors.push(`face ${face}'s neighbour ${other} is no face of the mesh`);
            }
            else if (other === face)
            {
                errors.push(`face ${face} is its own neighbour`);
            }
            else if (wordAt(adjacency, other * 3) !== face
                && wordAt(adjacency, other * 3 + 1) !== face
                && wordAt(adjacency, other * 3 + 2) !== face)
            {
                errors.push(`face ${face} names face ${other} as a neighbour, which does not `
                    + 'name it back');
            }
        }
    }
    return errors;
}
