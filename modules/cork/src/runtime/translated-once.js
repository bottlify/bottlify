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
 * is a transfer every time the region runs. Code that never ran is not
 * translated at all (`unrunStops`): a stop too, until it runs and is hot.
 */

import { MARK_X87, anyMarked, calleeBlocks, instructionCount, markAt, startAt, waysOn }
    from '../region.js';
import { trackedAt } from './summary.js';
import { spansHold } from './spans.js';

/** @param {import('../region.js').Block[]} blocks */
function blocksByStart(blocks){
    /** @type {Map<number, import('../region.js').Block>} */
    const byStart = new Map();
    for (const block of blocks)
    {
        byStart.set(block.start, block);
    }
    return byStart;
}

/**
 * The addresses a region formed at its entry is to stop at, each one `holderAt` names
 * held at the x87 top the region has there: a start of the entry's own code (not inside
 * a callee formed in) on a loop that lies wholly in the code of the region holding it, and
 * a callee formed in, with no loop of its own, that is on no loop of the region, or on one
 * the holder holds whole.
 *
 * @param {import('../region.js').Region} region  formed with stops at code that never ran
 * @param {number} entryTop
 * @param {(address: number, top: number) => import('./spans.js').Spans | null} holderAt  the
 *     blocks' spans of the region with an entry at the address and top, in address order,
 *     or null
 * @returns {number[]}
 */
export function stopsOf(region, entryTop, holderAt){
    const { blocks, entry } = region;
    /** @type {Map<number, number>} */
    const index = new Map();
    for (let at = 0; at < blocks.length; at++)
    {
        index.set(blocks[at].start, at);
    }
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
    const byStart = blocksByStart(blocks);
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
    const loopOf = loops(blocks, index, callees, returns);
    // A callee with a loop of its own is no short routine: its copy is the code its loop
    // was formed best as, and a call to wherever else it is held ran the loop at half speed.
    const looping = new Set([...bodies].filter(([, body])=>body.some(start=>{
        const loop = loopOf[/** @type {number} */ (index.get(start))];
        return loop !== null && loop.every(other=>body.includes(blocks[other].start));
    })).map(([callee])=>callee));
    const x87 = blocks.some(block=>anyMarked(block, MARK_X87));
    const tracked = x87 ? trackedAt(region, entryTop) : null;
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
            : loop.every(other=>spansHold(spans, blocks[other].start)))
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
            for (let i = 1; i < instructionCount(block); i++)
            {
                if (x87 && (markAt(block, i - 1) & MARK_X87) !== 0)
                {
                    break;
                }
                consider(startAt(block, i), at, top);
            }
        }
    });
    return [...new Set(stops)].sort((a, b)=>a - b);
}


/**
 * By block, the blocks of the loop it is on (its strongly connected component, when that
 * has a cycle), or null: Tarjan's algorithm, without recursion.
 *
 * @param {import('../region.js').Block[]} blocks
 * @param {Map<number, number>} index  by start, the block's place
 * @param {Set<number>} callees
 * @param {Map<number, number[]>} returns
 * @returns {(number[] | null)[]}
 */
function loops(blocks, index, callees, returns){
    const count = blocks.length;
    // Repeated edges have the same low link. Keep them instead of building
    // a set per block to remove them.
    const edges = blocks.map(block=>{
        /** @type {number[]} */
        const out = [];
        for (const address of waysOn(block))
        {
            const to = index.get(address);
            if (to !== undefined)
            {
                out.push(to);
            }
        }
        for (const address of block.exit.targets)
        {
            if (callees.has(address))
            {
                out.push(/** @type {number} */ (index.get(address)));
            }
        }
        const back = returns.get(block.start);
        if (back)
        {
            for (const address of back)
            {
                out.push(/** @type {number} */ (index.get(address)));
            }
        }
        return out;
    });
    const order = new Array(count).fill(-1);
    const low = new Array(count).fill(0);
    const onStack = new Array(count).fill(false);
    /** @type {(number[] | null)[]} */
    const out = new Array(count).fill(null);
    /** @type {number[]} */
    const stack = [];
    const cursor = new Array(count).fill(0);
    /** @type {number[]} */
    const work = [];
    let counter = 0;
    for (let root = 0; root < count; root++)
    {
        if (order[root] >= 0)
        {
            continue;
        }
        work.push(root);
        order[root] = low[root] = counter++;
        stack.push(root);
        onStack[root] = true;
        while (work.length > 0)
        {
            const at = work[work.length - 1];
            const edge = cursor[at];
            if (edge < edges[at].length)
            {
                cursor[at]++;
                const to = /** @type {number} */ (edges[at][edge]);
                if (order[to] < 0)
                {
                    order[to] = low[to] = counter++;
                    stack.push(to);
                    onStack[to] = true;
                    work.push(to);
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
                const parent = work[work.length - 1];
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

/**
 * The addresses a region formed at its entry is to stop at because they never ran: a
 * block of the entry's own function and a callee formed in, each reached only by a jump,
 * a call or a return that the interpreters have not taken there (`seen`). The rare paths
 * of a hot function - error branches, the cases a run never meets - are more than half of
 * what forming reaches, and a stop leaves for the runtime instead, which interprets the
 * code and forms it once it is hot. A fall-through is not stopped: the interpreters
 * count no start they did not jump to, so its having run is not known.
 *
 * @param {import('../region.js').Region} region
 * @param {(address: number) => boolean} seen
 * @returns {number[]}
 */
export function unrunStops({ blocks, entry }, seen){
    /** @type {Map<number, import('../region.js').Block>} */
    const byStart = new Map();
    /** The callees formed in, by their entries. @type {Set<number>} */
    const callees = new Set();
    /** Starts some block falls through to. @type {Set<number>} */
    const fallen = new Set();
    for (const block of blocks)
    {
        byStart.set(block.start, block);
        const { exit } = block;
        const { kind, targets, predicted, next } = exit;
        if (kind === 'call' || kind === 'indirect' && predicted)
        {
            targets.forEach(target=>callees.add(target));
        }
        else if (kind === 'fallthrough' || kind === 'trap')
        {
            fallen.add(next);
        }
        else if ((kind === 'jcc' || kind === 'loop') && exit.table === undefined)
        {
            fallen.add(next);
        }
    }
    const inCallee = new Set([...callees].flatMap(callee=>calleeBlocks(byStart, callee)));
    /** @param {number} start */
    const stopped = start=>start !== entry && !fallen.has(start)
        && (callees.has(start) || !inCallee.has(start)) && !seen(start);
    // Only the stops the region still reaches from its entry: one past another stop is
    // left out with it, and a record keeps no address that changes nothing.
    /** @type {number[]} */
    const stops = [];
    const met = new Set([entry]);
    const work = [entry];
    while (work.length > 0)
    {
        const block = byStart.get(/** @type {number} */ (work.pop()));
        if (block === undefined)
        {
            continue;
        }
        const { kind, targets, predicted } = block.exit;
        const ways = waysOn(block);
        const calls = kind === 'call' || kind === 'indirect' && predicted ? targets.length : 0;
        for (let i = 0; i < ways.length + calls; i++)
        {
            const at = i < ways.length ? ways[i] : targets[i - ways.length];
            if (!met.has(at) && byStart.has(at))
            {
                met.add(at);
                if (stopped(at))
                {
                    stops.push(at);
                }
                else
                {
                    work.push(at);
                }
            }
        }
    }
    return stops.sort((a, b)=>a - b);
}

/**
 * The span of a region's own function: from the first to the end of the last of its blocks
 * that are not a callee's formed in.
 *
 * @param {import('../region.js').Region} region
 * @returns {[number, number]}
 */
export function ownSpan({ blocks }){
    const byStart = blocksByStart(blocks);
    const inCallee = new Set(blocks.flatMap(({ exit })=>(exit.kind === 'call'
        || exit.kind === 'indirect' && exit.predicted ? exit.targets : []))
        .flatMap(callee=>calleeBlocks(byStart, callee)));
    const own = blocks.filter(block=>!inCallee.has(block.start));
    return own.length === 0 ? [0, 0] : [Math.min(...own.map(block=>block.start)),
        Math.max(...own.map(block=>block.end))];
}
