/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Code another region holds is translated once, where that costs no loop a
 * transfer. A region formed after others stops where they have an entry and
 * goes there instead (`stops` of `formRegion`) in two cases: a callee formed
 * in that every caller copied - called instead, unless the call is on a loop
 * of the caller's - and a loop translated before the function around it,
 * which the function enters rather than copies. Code reached on a straight
 * path - a far branch, a tail two entries share - stays copied: a stop there
 * is a transfer every time the region runs.
 */

import { calleeBlocks, waysOn } from '../region.js';
import { isX87, trackRegion } from '../emit/x87.js';

/**
 * The addresses a region formed at its entry is to stop at, each one `holderAt` names
 * held at the x87 top the region has there: a start of the entry's own code (not inside
 * a callee formed in) on a loop that lies wholly in the code of the region holding it, and
 * a callee formed in, with no loop of its own, that is on no loop of the region, or on one
 * the holder holds whole.
 *
 * @param {import('../region.js').Region} region  formed without stops
 * @param {number} entryTop
 * @param {(address: number, top: number) => [number, number][] | null} holderAt  the
 *     blocks' spans of the region with an entry at the address and top, in address order,
 *     or null
 * @returns {number[]}
 */
export function stopsOf(region, entryTop, holderAt){
    const { blocks, entry } = region;
    const index = new Map(blocks.map((block, at)=>[block.start, at]));
    /** The callees formed in, by their entries. */
    const callees = new Set();
    for (const block of blocks)
    {
        const { kind, targets, predicted } = block.exit;
        for (const callee of kind === 'call' || kind === 'indirect' && predicted ? targets : [])
        {
            if (index.has(callee))
            {
                callees.add(callee);
            }
        }
    }
    const byStart = new Map(blocks.map(block=>[block.start, block]));
    /** By callee, its blocks as its own branches reach them, past its calls. */
    const bodies = new Map([...callees].map(callee=>[callee, calleeBlocks(byStart, callee)]));
    const inCallee = new Set([...bodies.values()].flat());
    // A callee's `ret` goes back after every call of it the region makes, whether or not
    // what it calls in turn is formed in: the guest's loops, not this form's.
    /** @type {Map<number, number[]>} */
    const returns = new Map();
    for (const block of blocks)
    {
        const { kind, targets, predicted, next } = block.exit;
        for (const callee of kind === 'call' || kind === 'indirect' && predicted ? targets : [])
        {
            for (const start of bodies.get(callee) ?? [])
            {
                if (byStart.get(start)?.exit.kind === 'ret' && index.has(next))
                {
                    returns.set(start, [...returns.get(start) ?? [], next]);
                }
            }
        }
    }
    const loopOf = loops(blocks, index, at=>[...waysOn(blocks[at]),
        ...blocks[at].exit.targets.filter(target=>callees.has(target)),
        ...returns.get(blocks[at].start) ?? []]);
    // A callee with a loop of its own is no short routine: its copy is the code its loop
    // was formed best as, and a call to wherever else it is held ran the loop at half speed.
    const looping = new Set([...bodies].filter(([, body])=>body.some(start=>{
        const loop = loopOf[/** @type {number} */ (index.get(start))];
        return loop !== null && loop.every(other=>body.includes(blocks[other].start));
    })).map(([callee])=>callee));
    const x87 = blocks.some(block=>block.instructions.some(isX87));
    const tracked = x87 ? trackRegion(region, entryTop) : null;
    /** @type {number[]} */
    const stops = [];
    /** @param {number} address @param {number} at  its block @param {number | undefined} top */
    const consider = (address, at, top)=>{
        if (address === entry || top === undefined)
        {
            return;
        }
        const spans = holderAt(address, top);
        if (spans === null)
        {
            return;
        }
        const loop = loopOf[at];
        if (loop === null ? callees.has(address) && !looping.has(address)
            : loop.every(other=>holds(spans, blocks[other].start)))
        {
            stops.push(address);
        }
    };
    blocks.forEach((block, at)=>{
        if (!inCallee.has(block.start) || callees.has(block.start))
        {
            // The top a block starts at; past an x87 instruction inside it, not known here.
            const top = tracked === null ? entryTop : tracked.states[at]?.top;
            consider(block.start, at, top);
            if (inCallee.has(block.start))
            {
                return;
            }
            for (let i = 1; i < block.instructions.length; i++)
            {
                if (x87 && isX87(block.instructions[i - 1]))
                {
                    break;
                }
                consider(block.instructions[i].eip, at, top);
            }
        }
    });
    return [...new Set(stops)].sort((a, b)=>a - b);
}

/**
 * Whether a region's spans hold a block start.
 * @param {[number, number][]} spans  in address order @param {number} start
 */
function holds(spans, start){
    let lo = 0;
    let hi = spans.length;
    while (lo < hi)
    {
        const mid = (lo + hi) >> 1;
        if (spans[mid][1] <= start)
        {
            lo = mid + 1;
        }
        else
        {
            hi = mid;
        }
    }
    return lo < spans.length && spans[lo][0] <= start;
}

/**
 * By block, the blocks of the loop it is on (its strongly connected component, when that
 * has a cycle), or null: Tarjan's algorithm, without recursion.
 *
 * @param {import('../region.js').Block[]} blocks
 * @param {Map<number, number>} index  by start, the block's place
 * @param {(at: number) => number[]} next  the addresses a block goes on to
 * @returns {(number[] | null)[]}
 */
function loops(blocks, index, next){
    const count = blocks.length;
    const edges = blocks.map((_, at)=>[...new Set(next(at).map(address=>index.get(address))
        .filter(to=>to !== undefined))]);
    const order = new Array(count).fill(-1);
    const low = new Array(count).fill(0);
    const onStack = new Array(count).fill(false);
    /** @type {(number[] | null)[]} */
    const out = new Array(count).fill(null);
    /** @type {number[]} */
    const stack = [];
    let counter = 0;
    for (let root = 0; root < count; root++)
    {
        if (order[root] >= 0)
        {
            continue;
        }
        /** @type {[number, number][]} block, next edge to look at */
        const work = [[root, 0]];
        order[root] = low[root] = counter++;
        stack.push(root);
        onStack[root] = true;
        while (work.length > 0)
        {
            const top = work[work.length - 1];
            const [at, edge] = top;
            if (edge < edges[at].length)
            {
                top[1]++;
                const to = /** @type {number} */ (edges[at][edge]);
                if (order[to] < 0)
                {
                    order[to] = low[to] = counter++;
                    stack.push(to);
                    onStack[to] = true;
                    work.push([to, 0]);
                }
                else if (onStack[to])
                {
                    low[at] = Math.min(low[at], order[to]);
                }
                continue;
            }
            work.pop();
            if (work.length > 0)
            {
                const parent = work[work.length - 1][0];
                low[parent] = Math.min(low[parent], low[at]);
            }
            if (low[at] === order[at])
            {
                /** @type {number[]} */
                const component = [];
                let one = -1;
                while (one !== at)
                {
                    one = /** @type {number} */ (stack.pop());
                    onStack[one] = false;
                    component.push(one);
                }
                if (component.length > 1 || edges[at].includes(at))
                {
                    for (const member of component)
                    {
                        out[member] = component;
                    }
                }
            }
        }
    }
    return out;
}
