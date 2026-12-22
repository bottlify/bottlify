/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A region enters a loop or calls a short callee already held elsewhere
 * when that saves a copy without splitting a hot loop. Straight paths stay
 * together to avoid a transfer on every visit. Unvisited branches can wait
 * for the interpreter to find them hot.
 */

import { MARK_X87, anyMarked, calleesOf, instructionCount, markAt, startAt, waysOn }
    from '../region.js';
import { closeTables, i32Table, openTables } from '../emit/workspace.js';
import { trackedAt } from './summary.js';
import { NO_FACTS } from './region-facts.js';

/** @typedef {import('../region.js').Block} Block */
/** @typedef {import('../region.js').Region} Region */

const CALLEE = 1;
const INSIDE = 2;
const FALLEN = 4;
const MET = 8;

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

/** All three questions need the same boundary between the entry and its callees. */
class Walk {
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
            if (exit.kind === 'fallthrough' || exit.kind === 'trap'
                || (exit.kind === 'jcc' || exit.kind === 'loop') && exit.table === undefined)
            {
                const to = indexOf(blocks, exit.next);
                if (to >= 0)
                {
                    this.flags[to] |= FALLEN;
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

/** @param {Region} region @param {number} entryTop
 * @param {(address: number, top: number) => number} holderAt  its facts, or `NO_FACTS`
 * @param {(facts: number, address: number) => boolean} holds */
export function stopsOf(region, entryTop, holderAt, holds, skeleton = null){
    openTables();
    try
    {
        const { blocks, entry } = region;
        const walk = new Walk(blocks);
        const link = loops(walk);
        const tracked = blocks.some(hasX87) ? trackedAt(region, entryTop) : null;
        /** @type {number[]} */
        const stops = [];
        for (let at = 0; at < blocks.length; at++)
        {
            const block = blocks[at];
            const flags = walk.flags[at];
            const top = tracked === null ? entryTop : tracked.states[at]?.top;
            if (top === undefined || (flags & INSIDE) && !(flags & CALLEE)
                || link[at] < 0 && !(flags & CALLEE))
            {
                // A block another region of this function holds, on no loop of the function.
                if (skeleton !== null && link[at] < 0 && top !== undefined && !(flags & INSIDE)
                    && block.start !== entry && holderAt(block.start, top) !== NO_FACTS
                    && skeleton.owner(entry) >= 0
                    && skeleton.owner(block.start) === skeleton.owner(entry)
                    && !skeleton.looped(block.start))
                {
                    stops.push(block.start);
                    stops.ofFunction = (stops.ofFunction ?? 0) + 1;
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

/** Stop only at an unvisited jump destination still reachable from the
 * entry. A fall-through has no jump count, so its having run is unknown.
 * @param {Region} region @param {(address: number) => boolean} seen */
export function unrunStops({ blocks, entry }, seen){
    openTables();
    try
    {
        const walk = new Walk(blocks);
        const { flags, work } = walk;
        /** @type {number[]} */
        const stops = [];
        const root = indexOf(blocks, entry);
        if (root < 0)
        {
            return stops;
        }
        flags[root] |= MET;
        work[0] = root;
        let count = 1;
        while (count)
        {
            const block = blocks[work[--count]];
            const ways = waysOn(block, walk.way);
            const calls = calleesOf(block.exit);
            for (let i = 0; i < ways.length + calls.length; i++)
            {
                const address = i < ways.length ? ways[i] : calls[i - ways.length];
                const at = indexOf(blocks, address);
                if (at < 0 || flags[at] & MET)
                {
                    continue;
                }
                flags[at] |= MET;
                if (!(flags[at] & FALLEN) && (flags[at] & CALLEE || !(flags[at] & INSIDE))
                    && !seen(address))
                {
                    stops.push(address);
                }
                else
                {
                    work[count++] = at;
                }
            }
        }
        return stops.sort(ascending);
    }
    finally
    {
        closeTables();
    }
}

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
