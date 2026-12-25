/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The shortest way from the roots of a heap snapshot to each object of a name: who holds it.
 * Weak edges are left out, and a WeakMap's from its key, which hold nothing by themselves; so is
 * what the debugger itself holds for the one who asks.
 *
 * @param {any} snapshot  the parsed `.heapsnapshot` @param {RegExp} wanted  over objects' names
 * @returns {string[][]} each way, from the root, a step as `edge -> name`
 */
export function heapPaths(snapshot, wanted){
    const { nodes, edges, strings, snapshot: { meta } } = snapshot;
    const NODE = meta.node_fields.length;
    const EDGE = meta.edge_fields.length;
    const [nodeTypes] = meta.node_types;
    const [edgeTypes] = meta.edge_types;
    const edgeCountAt = meta.node_fields.indexOf('edge_count');
    const count = nodes.length / NODE;
    const firstEdge = new Uint32Array(count + 1);
    for (let at = 0; at < count; at++)
    {
        firstEdge[at + 1] = firstEdge[at] + nodes[at * NODE + edgeCountAt] * EDGE;
    }
    const nameOf = (/** @type {number} */ at)=>String(strings[nodes[at * NODE + 1]]);
    const edgeName = (/** @type {number} */ edge)=>(
        ['element', 'hidden'].includes(edgeTypes[edges[edge]]) ? `[${edges[edge + 1]}]`
            : String(strings[edges[edge + 1]]));
    const from = new Int32Array(count).fill(-1);
    const by = new Uint32Array(count);
    from[0] = 0;
    /** @type {number[]} */
    const found = [];
    const queue = [0];
    for (let next = 0; next < queue.length; next++)
    {
        const at = queue[next];
        for (let edge = firstEdge[at]; edge < firstEdge[at + 1]; edge += EDGE)
        {
            const to = edges[edge + 2] / NODE;
            if (from[to] >= 0 || edgeTypes[edges[edge]] === 'weak'
                || / part of key |DevTools console/.test(edgeName(edge)))
            {
                continue;
            }
            from[to] = at;
            by[to] = edge;
            queue.push(to);
            if (['object', 'native'].includes(nodeTypes[nodes[to * NODE]])
                && wanted.test(nameOf(to)))
            {
                found.push(to);
            }
        }
    }
    return found.map(target=>{
        /** @type {string[]} */
        const steps = [];
        for (let at = target; at !== 0; at = from[at])
        {
            steps.push(`${edgeName(by[at])} -> ${nameOf(at).slice(0, 80)}`);
        }
        return steps.reverse();
    });
}
