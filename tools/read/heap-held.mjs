/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a worker's heap holds and what holds it, from a heap snapshot (`game.mjs
 * --heap-snapshot S`, or `--cpu-profile N --control PORT` then `/snapshot`; or any
 * `.heapsnapshot`): the bytes by kind of object - a class by its name, a plain object
 * by its first keys -, the owners by retained size (the dominator tree: what would be
 * freed with each), and, for the kinds a pattern names, the chains of owners that keep
 * them alive, by the edges' names. A sampling heap profile says what was allocated;
 * this says what is held at the moment of the snapshot.
 *
 *   node tools/read/heap-held.mjs <file.heapsnapshot> [--held PATTERN] [--top N]
 *       [--tree MB] [--diff <earlier.heapsnapshot>] [--path PATTERN]
 *
 * `--held` is a regular expression over the kinds (default: decoded instructions
 * and formed regions' shapes, `{op,|{blocks,|{instructions,`). `--tree` prints the
 * dominator tree down to owners retaining at least MB (default 1). `--diff` prints
 * the kinds by what they grew since an earlier snapshot of the same worker. `--path` prints
 * instead the shortest way from the roots to each object of a name (`^Memory$`: a run's).
 */

import { readFileSync } from 'node:fs';
import { heapPaths } from '../lib/heap-paths.mjs';
import { isMain } from '../lib/common.mjs';

/**
 * A snapshot's graph with each node's kind, first retainer, immediate dominator
 * and retained size.
 *
 * @param {any} snapshot  the parsed `.heapsnapshot`
 */
export function readSnapshot(snapshot){
    const meta = snapshot.snapshot.meta;
    const NODE = meta.node_fields.length;
    const EDGE = meta.edge_fields.length;
    const nodeTypes = meta.node_types[0];
    const edgeTypes = meta.edge_types[0];
    const { nodes, edges, strings } = snapshot;
    const count = nodes.length / NODE;
    const edgeCountAt = meta.node_fields.indexOf('edge_count');
    const firstEdge = new Uint32Array(count + 1);
    for (let at = 0, edge = 0; at < count; at++)
    {
        firstEdge[at] = edge;
        edge += nodes[at * NODE + edgeCountAt] * EDGE;
    }
    firstEdge[count] = edges.length;
    const typeOf = (/** @type {number} */ at)=>nodeTypes[nodes[at * NODE]];
    const nameOf = (/** @type {number} */ at)=>strings[nodes[at * NODE + 1]];
    const sizeOf = (/** @type {number} */ at)=>nodes[at * NODE + 3];
    const weak = edgeTypes.indexOf('weak');
    /** @param {number} edge */
    const edgeName = edge=>(['element', 'hidden'].includes(edgeTypes[edges[edge]])
        ? `[${edges[edge + 1]}]` : String(strings[edges[edge + 1]]));

    // A plain object's own property names, and every node's first strong retainer.
    /** @type {Map<number, string[]>} */
    const keys = new Map();
    const retainer = new Int32Array(count).fill(-1);
    /** @type {string[]} */
    const retainedBy = new Array(count);
    const predecessors = new Uint32Array(count + 1);
    for (let at = 0; at < count; at++)
    {
        for (let edge = firstEdge[at]; edge < firstEdge[at + 1]; edge += EDGE)
        {
            if (edges[edge] === weak)
            {
                continue;
            }
            const to = edges[edge + 2] / NODE;
            predecessors[to + 1]++;
            if (edgeTypes[edges[edge]] === 'property' && typeOf(at) === 'object'
                && nameOf(at) === 'Object')
            {
                const own = keys.get(at) ?? [];
                own.push(String(strings[edges[edge + 1]]));
                keys.set(at, own);
            }
            if (retainer[to] < 0 && typeOf(at) !== 'synthetic')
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
            const own = (keys.get(at) ?? []).filter(key=>key !== '__proto__');
            return `{${own.slice(0, 5).join(',')}}`;
        }
        if (type === 'code' && String(nameOf(at)).startsWith('system /'))
        {
            // V8's own kinds of code (bytecode, machine code, a script with its source).
            return `code:${String(nameOf(at)).slice(9).replace(/ @\d+/, '')}`;
        }
        return type === 'object' || type === 'closure' ? `${type}:${nameOf(at)}` : type;
    };

    // Dominators from the root (node 0) over strong edges, by Cooper, Harvey and
    // Kennedy's iteration in reverse postorder.
    for (let at = 0; at < count; at++)
    {
        predecessors[at + 1] += predecessors[at];
    }
    const from = new Uint32Array(predecessors[count]);
    const fill = predecessors.slice(0, count);
    const order = new Int32Array(count).fill(-1);
    /** @type {number[]} */
    const post = [];
    const stack = [0];
    const cursor = new Uint32Array(count);
    order[0] = -2;
    for (let at = 0; at < count; at++)
    {
        cursor[at] = firstEdge[at];
        for (let edge = firstEdge[at]; edge < firstEdge[at + 1]; edge += EDGE)
        {
            if (edges[edge] !== weak)
            {
                from[fill[edges[edge + 2] / NODE]++] = at;
            }
        }
    }
    while (stack.length > 0)
    {
        const at = stack[stack.length - 1];
        let pushed = false;
        while (cursor[at] < firstEdge[at + 1])
        {
            const edge = cursor[at];
            cursor[at] += EDGE;
            const to = edges[edge + 2] / NODE;
            if (edges[edge] !== weak && order[to] === -1)
            {
                order[to] = -2;
                stack.push(to);
                pushed = true;
                break;
            }
        }
        if (!pushed)
        {
            order[at] = post.length;
            post.push(at);
            stack.pop();
        }
    }
    const dominator = new Int32Array(count).fill(-1);
    dominator[0] = 0;
    /** @param {number} a @param {number} b */
    const meet = (a, b)=>{
        while (a !== b)
        {
            while (order[a] < order[b])
            {
                a = dominator[a];
            }
            while (order[b] < order[a])
            {
                b = dominator[b];
            }
        }
        return a;
    };
    for (let changed = true; changed;)
    {
        changed = false;
        for (let index = post.length - 2; index >= 0; index--)
        {
            const at = post[index];
            let next = -1;
            for (let p = predecessors[at]; p < predecessors[at + 1]; p++)
            {
                const by = from[p];
                if (dominator[by] >= 0 && order[by] >= 0)
                {
                    next = next < 0 ? by : meet(by, next);
                }
            }
            if (next >= 0 && dominator[at] !== next)
            {
                dominator[at] = next;
                changed = true;
            }
        }
    }
    const retained = new Float64Array(count);
    for (const at of post)
    {
        retained[at] += sizeOf(at);
        if (at !== 0 && dominator[at] >= 0)
        {
            retained[dominator[at]] += retained[at];
        }
    }
    return { count, typeOf, nameOf, sizeOf, kindOf, retainer, retainedBy, dominator, retained };
}

/**
 * Shallow bytes and counts by kind.
 *
 * @param {ReturnType<typeof readSnapshot>} graph
 * @param {RegExp} [held]  the kinds whose nodes are kept for their chains
 */
export function byKind(graph, held){
    /** @type {Map<string, { bytes: number, count: number, nodes: number[] }>} */
    const kinds = new Map();
    for (let at = 0; at < graph.count; at++)
    {
        const kind = graph.kindOf(at);
        const one = kinds.get(kind) ?? { bytes: 0, count: 0, nodes: [] };
        one.bytes += graph.sizeOf(at);
        one.count++;
        if (held?.test(kind))
        {
            one.nodes.push(at);
        }
        kinds.set(kind, one);
    }
    return kinds;
}

/**
 * Retained bytes by kind of the owners the roots hold alone, nearest the roots: where
 * the dominator tree is too wide to read (code shared by many, contexts by the
 * hundred), what each kind of top-level owner keeps.
 *
 * @param {ReturnType<typeof readSnapshot>} graph
 */
export function topOwners(graph){
    /** @type {Map<string, { bytes: number, count: number }>} */
    const kinds = new Map();
    for (let at = 1; at < graph.count; at++)
    {
        const by = graph.dominator[at];
        if (by < 0 || graph.typeOf(by) !== 'synthetic' || graph.typeOf(at) === 'synthetic')
        {
            continue;
        }
        const kind = graph.kindOf(at).replace(/ @\d+$/, '');
        const one = kinds.get(kind) ?? { bytes: 0, count: 0 };
        one.bytes += graph.retained[at];
        one.count++;
        kinds.set(kind, one);
    }
    return kinds;
}

/**
 * The dominator tree as lines, an owner's children under it, down to owners
 * retaining at least `least` bytes and `depth` levels; each with the edge that
 * first holds it.
 *
 * @param {ReturnType<typeof readSnapshot>} graph
 * @param {number} least
 * @param {number} [depth]
 */
export function ownerTree(graph, least, depth = 14){
    /** @type {Map<number, number[]>} */
    const children = new Map();
    for (let at = 1; at < graph.count; at++)
    {
        const by = graph.dominator[at];
        if (by >= 0 && graph.retained[at] >= least)
        {
            const list = children.get(by) ?? [];
            list.push(at);
            children.set(by, list);
        }
    }
    /** @type {string[]} */
    const lines = [];
    /** @param {number} at @param {number} level */
    const walk = (at, level)=>{
        const name = graph.typeOf(at) === 'string' ? 'string' : graph.kindOf(at);
        lines.push(`${(graph.retained[at] / 1048576).toFixed(2).padStart(8)}  ${'  '.repeat(level)}`
            + `${graph.retainedBy[at] ?? ''}: ${name}`);
        if (level < depth)
        {
            for (const child of (children.get(at) ?? [])
                .sort((a, b)=>graph.retained[b] - graph.retained[a]))
            {
                walk(child, level + 1);
            }
        }
    };
    walk(0, 0);
    return lines;
}

if (isMain(import.meta.url))
{
    const argv = process.argv.slice(2);
    const file = argv.find(one=>!one.startsWith('--')
        && !argv[argv.indexOf(one) - 1]?.startsWith('--'));
    if (!file)
    {
        console.log('usage: heap-held.mjs <file.heapsnapshot> [--held PATTERN] [--top N]'
            + ' [--tree MB] [--diff <earlier.heapsnapshot>] [--path PATTERN]');
        process.exit(1);
    }
    const option = (/** @type {string} */ name, /** @type {string} */ fallback)=>(argv.includes(name)
        ? argv[argv.indexOf(name) + 1] : fallback);
    if (argv.includes('--path'))
    {
        const paths = heapPaths(JSON.parse(readFileSync(file, 'utf8')),
            new RegExp(option('--path', '')));
        paths.forEach(steps=>console.log(steps.join('\n  ')));
        console.log(`${paths.length} held`);
        process.exit(0);
    }
    const held = new RegExp(option('--held', '^\\{(op|blocks|instructions),'));
    const top = Number(option('--top', '20'));
    const mb = (/** @type {number} */ bytes)=>(bytes / 1048576).toFixed(2);
    const graph = readSnapshot(JSON.parse(readFileSync(file, 'utf8')));
    const kinds = byKind(graph, held);
    let total = 0;
    for (const one of kinds.values())
    {
        total += one.bytes;
    }
    console.log(`${file}: ${graph.count} objects, ${mb(total)} MB shallow`);
    console.log('by kind (shallow MB, count):');
    for (const [kind, one] of [...kinds].sort((a, b)=>b[1].bytes - a[1].bytes).slice(0, top))
    {
        console.log(`  ${mb(one.bytes).padStart(8)}  ${String(one.count).padStart(8)}  ${kind}`);
    }
    console.log('top-level owners by kind (retained MB, count):');
    for (const [kind, one] of [...topOwners(graph)].sort((a, b)=>b[1].bytes - a[1].bytes)
        .slice(0, top))
    {
        console.log(`  ${mb(one.bytes).padStart(8)}  ${String(one.count).padStart(8)}  ${kind}`);
    }
    console.log(`owners (retained MB, the edge that first holds each: its kind), from ${
        option('--tree', '1')} MB:`);
    for (const line of ownerTree(graph, Number(option('--tree', '1')) * 1048576))
    {
        console.log(`  ${line}`);
    }
    if (argv.includes('--diff'))
    {
        const earlier = byKind(readSnapshot(JSON.parse(readFileSync(option('--diff', ''),
            'utf8'))));
        const grown = [...new Set([...kinds.keys(), ...earlier.keys()])].map(kind=>{
            const now = kinds.get(kind) ?? { bytes: 0, count: 0 };
            const then = earlier.get(kind) ?? { bytes: 0, count: 0 };
            return { kind, bytes: now.bytes - then.bytes, count: now.count - then.count };
        }).sort((a, b)=>Math.abs(b.bytes) - Math.abs(a.bytes)).slice(0, top);
        console.log('grown since the earlier snapshot (shallow MB, count):');
        for (const one of grown)
        {
            console.log(`  ${mb(one.bytes).padStart(8)}  ${String(one.count).padStart(8)}`
                + `  ${one.kind}`);
        }
    }
    // The chains that keep the named kinds, up to six named owners, arrays and maps'
    // insides left out.
    for (const [kind, one] of kinds)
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
            for (let at = start, step = 0; graph.retainer[at] >= 0 && step < 24 && path.length < 6;
                step++)
            {
                const edge = graph.retainedBy[at];
                at = graph.retainer[at];
                if (!edge.startsWith('[') && !/^\d+$/.test(edge))
                {
                    path.push(`${edge}<${graph.kindOf(at)}`);
                }
            }
            const chain = path.join(' ');
            chains.set(chain, (chains.get(chain) ?? 0) + 1);
        }
        console.log(`held ${kind}: ${one.count} (${mb(one.bytes)} MB shallow),`
            + ' by what keeps them:');
        for (const [chain, n] of [...chains].sort((a, b)=>b[1] - a[1]).slice(0, 8))
        {
            console.log(`  ${String(n).padStart(7)}  ${chain}`);
        }
    }
}
