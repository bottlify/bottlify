/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a worker's heap holds and what holds it, from a heap snapshot (`game.mjs
 * --cpu-profile N --control PORT`, then `/snapshot`; or any `.heapsnapshot`):
 * the bytes by kind of object - a class by its name, a plain object by its
 * first keys - and, for the kinds a pattern names, the chains of owners that
 * keep them alive, by the edges' names. A sampling heap profile says what was
 * allocated; this says what is held at the moment of the snapshot.
 *
 *   node tools/read/heap-held.mjs <file.heapsnapshot> [--held PATTERN] [--top N]
 *
 * `--held` is a regular expression over the kinds (default: decoded instructions
 * and formed regions' shapes, `{op,|{blocks,|{instructions,`).
 */

import { readFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const file = argv.find(one=>!one.startsWith('--')
    && !argv[argv.indexOf(one) - 1]?.startsWith('--'));
if (!file)
{
    console.log('usage: heap-held.mjs <file.heapsnapshot> [--held PATTERN] [--top N]');
    process.exit(1);
}
const option = (/** @type {string} */ name, /** @type {string} */ fallback)=>(argv.includes(name)
    ? argv[argv.indexOf(name) + 1] : fallback);
const held = new RegExp(option('--held', '^\\{(op|blocks|instructions),'));
const top = Number(option('--top', '20'));

const snapshot = JSON.parse(readFileSync(file, 'utf8'));
const meta = snapshot.snapshot.meta;
const NODE = meta.node_fields.length;
const EDGE = meta.edge_fields.length;
const nodeTypes = meta.node_types[0];
const edgeTypes = meta.edge_types[0];
const { nodes, edges, strings } = snapshot;
const count = nodes.length / NODE;
/** Each node's first edge, by node index. */
const firstEdge = new Uint32Array(count + 1);
for (let at = 0, edge = 0; at < count; at++)
{
    firstEdge[at] = edge;
    edge += nodes[at * NODE + 4] * EDGE;
}
firstEdge[count] = edges.length;
const typeOf = (/** @type {number} */ at)=>nodeTypes[nodes[at * NODE]];
const nameOf = (/** @type {number} */ at)=>strings[nodes[at * NODE + 1]];
const sizeOf = (/** @type {number} */ at)=>nodes[at * NODE + 3];
/** @param {number} edge */
const edgeName = edge=>(['element', 'hidden'].includes(edgeTypes[edges[edge]])
    ? `[${edges[edge + 1]}]` : String(strings[edges[edge + 1]]));

// A plain object's own property names, and every node's first strong retainer.
/** @type {Map<number, string[]>} */
const keys = new Map();
const retainer = new Int32Array(count).fill(-1);
const retainedBy = new Array(count);
for (let at = 0; at < count; at++)
{
    for (let edge = firstEdge[at]; edge < firstEdge[at + 1]; edge += EDGE)
    {
        const kind = edgeTypes[edges[edge]];
        const to = edges[edge + 2] / NODE;
        if (kind === 'property' && typeOf(at) === 'object' && nameOf(at) === 'Object')
        {
            const own = keys.get(at) ?? [];
            own.push(String(strings[edges[edge + 1]]));
            keys.set(at, own);
        }
        if (kind !== 'weak' && retainer[to] < 0 && typeOf(at) !== 'synthetic')
        {
            retainer[to] = at;
            retainedBy[to] = edgeName(edge);
        }
    }
}
/** @param {number} at */
const kindOf = at=>{
    const type = typeOf(at);
    if (type === 'object' && nameOf(at) === 'Object')
    {
        return `{${(keys.get(at) ?? []).filter(key=>key !== '__proto__').slice(0, 5).join(',')}}`;
    }
    return type === 'object' || type === 'closure' ? `${type}:${nameOf(at)}` : type;
};

/** @type {Map<string, { bytes: number, count: number, nodes: number[] }>} */
const byKind = new Map();
let total = 0;
for (let at = 0; at < count; at++)
{
    const kind = kindOf(at);
    const one = byKind.get(kind) ?? { bytes: 0, count: 0, nodes: [] };
    one.bytes += sizeOf(at);
    one.count++;
    if (held.test(kind))
    {
        one.nodes.push(at);
    }
    byKind.set(kind, one);
    total += sizeOf(at);
}
const mb = (/** @type {number} */ bytes)=>(bytes / 1048576).toFixed(2);
console.log(`${file}: ${count} objects, ${mb(total)} MB shallow`);
console.log('by kind (shallow MB, count):');
for (const [kind, one] of [...byKind].sort((a, b)=>b[1].bytes - a[1].bytes).slice(0, top))
{
    console.log(`  ${mb(one.bytes).padStart(8)}  ${String(one.count).padStart(8)}  ${kind}`);
}
// The chains that keep the named kinds, up to six named owners, arrays and maps' insides left out.
for (const [kind, one] of byKind)
{
    if (one.nodes.length === 0)
    {
        continue;
    }
    /** @type {Map<string, number>} */
    const chains = new Map();
    for (const start of one.nodes)
    {
        const path = [];
        for (let at = start, step = 0; retainer[at] >= 0 && step < 24 && path.length < 6; step++)
        {
            const edge = retainedBy[at];
            at = retainer[at];
            if (!edge.startsWith('['))
            {
                path.push(`${edge}<${kindOf(at)}`);
            }
        }
        const chain = path.join(' ');
        chains.set(chain, (chains.get(chain) ?? 0) + 1);
    }
    console.log(`held ${kind}: ${one.count} (${mb(one.bytes)} MB shallow), by what keeps them:`);
    for (const [chain, n] of [...chains].sort((a, b)=>b[1] - a[1]).slice(0, 8))
    {
        console.log(`  ${String(n).padStart(7)}  ${chain}`);
    }
}
