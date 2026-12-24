/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A region enters a loop or calls a short callee already held elsewhere
 * when that saves a copy without splitting a hot loop. Straight paths stay
 * together to avoid a transfer on every visit.
 */

import { MARK_X87, anyMarked, calleesOf, instructionCount, markAt, startAt, waysOn }
    from '../region.js';
import { closeTables, i32Table, openTables } from '../emit/workspace.js';
import { trackedAt } from './summary.js';
import { NO_FACTS } from './region-facts.js';

/** @typedef {import('../region.js').Block} Block */
/** @typedef {import('../region.js').Region} Region */

const CALLEE = 1;
/** A block of a function formed into its caller (`Walk.flags`). */
export const INSIDE = 2;

/** A formed region's blocks are already in address order.
 * @param {Block[]} blocks @param {number} address */
function indexOf(blocks, address){
    let lo = 0;
    let hi = blocks.length;
    while (lo < hi)
    {
        const mid = (lo + hi) >>> 1;
        const start = blocks[mid].start;
        if (start === address)
        {
            return mid;
        }
        if (start < address)
        {
            lo = mid + 1;
        }
        else
        {
            hi = mid;
        }
    }
    return -1;
}

/** Every question here needs the same boundary between the entry and its callees. */
export class Walk {
    /** @param {Block[]} blocks */
    constructor(blocks){
        this.blocks = blocks;
        this.flags = i32Table(blocks.length);
        this.work = i32Table(blocks.length);
        this.member = i32Table(blocks.length);
        this.way = [0];
        this.visit = 0;
        for (let at = 0; at < blocks.length; at++)
        {
            const exit = blocks[at].exit;
            const calls = calleesOf(exit);
            for (let i = 0; i < calls.length; i++)
            {
                const to = indexOf(blocks, calls[i]);
                if (to >= 0)
                {
                    this.flags[to] |= CALLEE;
                }
            }
        }
        for (let at = 0; at < blocks.length; at++)
        {
            if (this.flags[at] & CALLEE)
            {
                this.body(at);
            }
        }
    }

    /** The callee's own branches, past calls. Mark on enqueue so a switch with
     * repeated destinations never needs more room than there are blocks.
     * @param {number} root */
    body(root){
        const { blocks, work, member, flags } = this;
        const visit = ++this.visit;
        work[0] = root;
        member[root] = visit;
        let count = 1;
        for (let i = 0; i < count; i++)
        {
            const at = work[i];
            flags[at] |= INSIDE;
            const ways = waysOn(blocks[at], this.way);
            for (let k = 0; k < ways.length; k++)
            {
                const to = indexOf(blocks, ways[k]);
                if (to >= 0 && member[to] !== visit)
                {
                    member[to] = visit;
                    work[count++] = to;
                }
            }
        }
        return count;
    }
}

/**
 * The bytes of a region's code its entry no longer reaches with `stops`: what stopping there
 * leaves to others.
 *
 * @param {Walk} walk @param {number} entry  its block's index @param {number[]} stops  indices
 */
function leftOut(walk, entry, stops){
    const { blocks, work, member } = walk;
    const visit = ++walk.visit;
    stops.forEach(at=>{
        member[at] = visit;
    });
    let left = 0;
    for (const { start, end } of blocks)
    {
        left += end - start;
    }
    work[0] = entry;
    member[entry] = visit;
    for (let i = 0, count = 1; i < count; i++)
    {
        const block = blocks[work[i]];
        left -= block.end - block.start;
        for (const ways of [waysOn(block, walk.way), calleesOf(block.exit)])
        {
            for (let k = 0; k < ways.length; k++)
            {
                const to = indexOf(blocks, ways[k]);
                if (to >= 0 && member[to] !== visit)
                {
                    member[to] = visit;
                    work[count++] = to;
                }
            }
        }
    }
    return left;
}

/** One bit per possible edge bounds even the returns of a shared callee
 * and switches with many more cases than the region has blocks. */
class Edges {
    /** @param {Walk} walk */
    constructor(walk){
        const { blocks, work } = walk;
        this.words = (blocks.length + 31) >>> 5;
        this.bits = i32Table(blocks.length * this.words);
        for (let at = 0; at < blocks.length; at++)
        {
            const block = blocks[at];
            const ways = waysOn(block, walk.way);
            for (let i = 0; i < ways.length; i++)
            {
                this.add(at, indexOf(blocks, ways[i]));
            }
            const calls = calleesOf(block.exit);
            for (let i = 0; i < calls.length; i++)
            {
                const to = indexOf(blocks, calls[i]);
                if (to < 0)
                {
                    continue;
                }
                this.add(at, to);
                const back = indexOf(blocks, block.exit.next);
                if (back >= 0)
                {
                    const count = walk.body(to);
                    for (let k = 0; k < count; k++)
                    {
                        if (blocks[work[k]].exit.kind === 'ret')
                        {
                            this.add(work[k], back);
                        }
                    }
                }
            }
        }
    }

    /** @param {number} at @param {number} to */
    add(at, to){
        if (to >= 0)
        {
            this.bits[at * this.words + (to >>> 5)] |= 1 << (to & 31);
        }
    }

    /** @param {number} at @param {number} from */
    next(at, from){
        const base = at * this.words;
        let mask = -1 << (from & 31);
        for (let word = from >>> 5; word < this.words; word++)
        {
            const bits = this.bits[base + word] & mask;
            if (bits)
            {
                return word * 32 + 31 - Math.clz32(bits & -bits);
            }
            mask = -1;
        }
        return -1;
    }
}

/** Tarjan's components, linked in a circle so a loop can be walked from
 * any member. A singleton without a self edge has no link.
 * @param {Walk} walk */
function loops(walk){
    const edges = new Edges(walk);
    const count = walk.blocks.length;
    const order = i32Table(count);
    const low = i32Table(count);
    const stack = i32Table(count);
    const cursor = i32Table(count);
    const link = i32Table(count).fill(-1);
    const work = walk.work;
    let counter = 0;
    let size = 0;
    for (let root = 0; root < count; root++)
    {
        if (order[root])
        {
            continue;
        }
        let depth = 1;
        work[0] = root;
        order[root] = low[root] = ++counter;
        stack[size++] = root;
        while (depth)
        {
            const at = work[depth - 1];
            const to = edges.next(at, cursor[at]);
            if (to >= 0)
            {
                cursor[at] = to + 1;
                if (!order[to])
                {
                    order[to] = low[to] = ++counter;
                    stack[size++] = to;
                    work[depth++] = to;
                }
                else if (order[to] > 0)
                {
                    low[at] = Math.min(low[at], order[to]);
                }
                continue;
            }
            if (--depth)
            {
                const parent = work[depth - 1];
                low[parent] = Math.min(low[parent], low[at]);
            }
            if (low[at] === order[at])
            {
                const cycle = stack[size - 1] !== at || edges.next(at, at) === at;
                let prev = at;
                do {
                    const one = stack[--size];
                    order[one] = -1;
                    if (cycle)
                    {
                        link[one] = prev;
                    }
                    prev = one;
                } while (prev !== at);
            }
        }
    }
    return link;
}

/** A loop wholly inside the callee makes it worth keeping in its caller.
 * @param {Walk} walk @param {number} at @param {Int32Array} link */
function looping(walk, at, link){
    const count = walk.body(at);
    for (let i = 0; i < count; i++)
    {
        const start = walk.work[i];
        let other = link[start];
        while (other >= 0 && walk.member[other] === walk.visit)
        {
            if (other === start)
            {
                return true;
            }
            other = link[other];
        }
    }
    return false;
}

/** @param {number} a @param {number} b */
const ascending = (a, b)=>a - b;

/** Room for the way `waysOn` answers past a call. @type {number[]} */
const WAY = [0];

/**
 * Whether a region holds so little of the loop round a switch that what it runs leaves it: more
 * ways were cut by its room than cases came in. A bytecode interpreter's loop is entered at each
 * return from what its cases call, and was formed again for every one: 256 blocks of 114 cases,
 * 207 ways cut. Lua's, of 44 cases that ran, fits but for 17, and is worth its copies.
 * @param {Region} region @param {Block} block  the switch's
 */
function tooSmallFor({ blocks, stops }, block){
    const held = new Set(blocks.map(({ start })=>start));
    const cut = new Set();
    for (const one of blocks)
    {
        for (const way of waysOn(one, WAY))
        {
            !held.has(way) && !stops?.includes(way) && cut.add(way);
        }
    }
    const cases = new Set(block.exit.targets.filter(target=>held.has(target)));
    return cut.size > cases.size;
}

/** @param {Region} region @param {number} entryTop
 * @param {(address: number, top: number) => number} holderAt  its facts, or `NO_FACTS`
 * @param {(facts: number, address: number) => boolean} holds
 * @param {boolean} [switchOnce]  a region too small for a loop's cases stops at its switch
 * @param {import('./by-function.js').Known | null} [known]  what a map knows of its image */
export function stopsOf(region, entryTop, holderAt, holds, switchOnce = false, known = null){
    openTables();
    try
    {
        const { blocks, entry } = region;
        const walk = new Walk(blocks);
        const link = loops(walk);
        const own = known === null ? -1 : known.functionOf(entry);
        const tracked = blocks.some(hasX87) ? trackedAt(region, entryTop) : null;
        /** @type {number[]} */
        const stops = [];
        /** Those a map gives, by index. @type {number[]} */
        const mapped = [];
        for (let at = 0; at < blocks.length; at++)
        {
            const block = blocks[at];
            const flags = walk.flags[at];
            const top = tracked === null ? entryTop : tracked.states[at]?.top;
            // Whoever holds the switch of a loop that does not fit goes on from there.
            if (switchOnce && region.full && block.exit.table !== undefined && top !== undefined
                && !(flags & INSIDE) && block.start !== entry
                && holderAt(block.start, top) !== NO_FACTS && tooSmallFor(region, block))
            {
                stops.push(block.start);
                continue;
            }
            if (top === undefined || (flags & INSIDE) && !(flags & CALLEE)
                || link[at] < 0 && !(flags & CALLEE))
            {
                // A block of the entry's function another region holds, on no loop of either.
                if (known !== null && own >= 0 && top !== undefined && link[at] < 0
                    && !(flags & INSIDE) && block.start !== entry
                    && holderAt(block.start, top) !== NO_FACTS
                    && known.functionOf(block.start) === own && !known.looped(block.start))
                {
                    mapped.push(at);
                }
                continue;
            }
            const count = flags & INSIDE ? 1 : Math.max(1, instructionCount(block));
            for (let i = 0; i < count; i++)
            {
                if (i && tracked && (markAt(block, i - 1) & MARK_X87))
                {
                    break;
                }
                const address = i ? startAt(block, i) : block.start;
                const holder = address === entry ? NO_FACTS : holderAt(address, top);
                if (holder === NO_FACTS)
                {
                    continue;
                }
                if (link[at] < 0)
                {
                    if (!looping(walk, at, link))
                    {
                        stops.push(address);
                    }
                    continue;
                }
                let other = at;
                while (holds(holder, blocks[other].start))
                {
                    other = link[other];
                    if (other === at)
                    {
                        stops.push(address);
                        break;
                    }
                }
            }
        }
        if (known !== null && mapped.length > 0
            && leftOut(walk, indexOf(blocks, entry), mapped) >= known.least)
        {
            known.stops += mapped.length;
            mapped.forEach(at=>stops.push(blocks[at].start));
        }
        // Overlapping blocks can name the same instruction.
        if (stops.length > 1)
        {
            stops.sort(ascending);
            let kept = 1;
            for (let i = 1; i < stops.length; i++)
            {
                if (stops[i] !== stops[kept - 1])
                {
                    stops[kept++] = stops[i];
                }
            }
            stops.length = kept;
        }
        return stops;
    }
    finally
    {
        closeTables();
    }
}

/** @param {Block} block */
const hasX87 = block=>anyMarked(block, MARK_X87);

/** The span of the region outside its callees.
 * @param {Region} region @returns {[number, number]} */
export function ownSpan({ blocks }){
    openTables();
    try
    {
        const { flags } = new Walk(blocks);
        let from = Infinity;
        let to = 0;
        for (let i = 0; i < blocks.length; i++)
        {
            if (!(flags[i] & INSIDE))
            {
                from = Math.min(from, blocks[i].start);
                to = Math.max(to, blocks[i].end);
            }
        }
        return from === Infinity ? [0, 0] : [from, to];
    }
    finally
    {
        closeTables();
    }
}
