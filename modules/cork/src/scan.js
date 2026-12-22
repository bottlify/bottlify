/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a pass over an image's code knows before it runs: where its functions and its blocks
 * start, and which blocks lie on a loop of their function (`roadmap/skeleton-product.md`). A
 * hint of what to form together: where it is wrong or knows nothing, the translator does what
 * it does without it, and the code runs the same.
 *
 * The walk goes from the entry points the image names - its entry, its exports, x64's unwind
 * table - along jumps, calls and switch tables, then from what its data points at. Everything
 * found is a mark on a byte of the code and an edge in a flat list; no object is made for a
 * function or a block.
 */

import { decodeScratch, MODE_64 } from './decode/decoder.js';

/**
 * An image's code as a scan reads it, every address an offset into the image.
 *
 * @typedef {Object} ScannedImage
 * @property {Uint8Array} bytes  the image laid out at `base`; what is no code, table or pointer
 *     may be left zero
 * @property {number} base  the address its own pointers count from
 * @property {32 | 64} bits
 * @property {[number, number][]} code  its executable ranges, in order
 * @property {Iterable<number>} entries  where code is known to start
 * @property {Iterable<number>} pointers  where a pointer may lie
 * @property {boolean} relocated  whether `pointers` are all there are: its relocations, and not
 *     every word of its data
 */

/** What is known of a byte of the code: an instruction starts here and its run is walked, or is
 * walked up to a jump whose table was not found; a block, a function; a block that a way into
 * a walked run made; one on a loop. */
const WALKED = 1, OPEN = 2, BLOCK = 4, START = 8, SPLIT = 16, LOOPED = 32;
/** The most entries of one switch table. */
const TABLE_MOST = 1024;

/** Numbers in a row that grows. */
class Numbers {
    words = new Int32Array(1024);
    count = 0;

    /** @param {number} value */
    push(value){
        if (this.count === this.words.length)
        {
            const wider = new Int32Array(2 * this.count);
            wider.set(this.words);
            this.words = wider;
        }
        this.words[this.count++] = value;
    }

    pop(){
        return this.words[--this.count];
    }
}

/** Where a jump through a register or memory may read its target. */
const table = { base: -1, disp: 0, scale: 0, found: false };

/** @param {import('./decode/decoder.js').Operand | undefined} operand */
function noteTable(operand){
    table.found = operand?.kind === 'mem' && (operand.index ?? -1) >= 0
        && (operand.scale === 4 || operand.scale === 8);
    if (table.found)
    {
        const { base = -1, disp = 0, scale = 0 } = /** @type {NonNullable<typeof operand>} */ (
            operand);
        Object.assign(table, { base, disp, scale });
    }
}

/**
 * The code of `image`, scanned: its blocks in order, each an offset, and beside each its marks
 * (`isStart`, `isLooped`).
 *
 * @param {ScannedImage} image
 * @returns {{ blocks: Int32Array, marks: Uint8Array }}
 */
export function scanCode(image){
    const { bytes, base, bits, code } = image;
    const wide = bits === 64;
    const mode = wide ? MODE_64 : undefined;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const word = wide ? 8 : 4;
    const from = code[0]?.[0] ?? 0;
    const to = code[code.length - 1]?.[1] ?? 0;
    const known = new Uint8Array(to - from);
    /** @param {number} at */
    const isCode = at=>at >= from && at < to && (code.length === 1
        || code.some(([start, end])=>at >= start && at < end));
    const read = (/** @type {number} */ address)=>bytes[address - base] ?? 0;
    /** The offset a pointer at `at` names, or -1. @param {number} at */
    const pointed = at=>{
        if (at < 0 || at + word > bytes.length)
        {
            return -1;
        }
        const target = (wide ? Number(view.getBigUint64(at, true))
            : view.getUint32(at, true)) - base;
        return isCode(target) ? target : -1;
    };
    /** Where the image's relocations say a pointer is: a table ends where they do. */
    const relocations = image.relocated ? new Set(image.pointers) : null;

    const functions = new Numbers();
    const ways = new Numbers();
    const run = new Numbers();
    /** Edges between blocks as pairs, from and to. */
    const edges = new Numbers();
    /** @param {number} a @param {number} b */
    const edge = (a, b)=>{
        edges.push(a);
        edges.push(b);
    };
    /** @param {number} at */
    const start = at=>{
        if (isCode(at) && !(known[at - from] & START))
        {
            known[at - from] |= START;
            functions.push(at);
        }
    };
    const tables = new Set();
    /**
     * Follows a switch table at `at` from the block `block`: words of the image's own width,
     * or `step` 4 with offsets from `origin`. It ends at what names no code, where another
     * table begins or the relocations stop.
     *
     * @param {number} at @param {number} step @param {number} origin  -1 for pointers
     * @param {number} block
     */
    const followTable = (at, step, origin, block)=>{
        for (let i = 0; i < TABLE_MOST; i++)
        {
            const slot = at + i * step;
            if (i > 0 && tables.has(slot) || slot < 0 || slot + step > bytes.length
                || origin < 0 && relocations !== null && !relocations.has(slot))
            {
                break;
            }
            const target = origin < 0 ? pointed(slot) : view.getInt32(slot, true) + origin;
            if (!isCode(target))
            {
                break;
            }
            tables.add(at);
            ways.push(target);
            edge(block, target);
        }
        return tables.has(at);
    };

    /**
     * Walks the blocks of the function at `first`.
     * @param {number} first
     */
    const walk = first=>{
        ways.push(first);
        while (ways.count > 0)
        {
            let block = ways.pop();
            if (!isCode(block) || known[block - from] & BLOCK)
            {
                continue;
            }
            known[block - from] |= BLOCK;
            if (known[block - from] & WALKED)
            {
                known[block - from] |= SPLIT;
                continue;
            }
            /** The last address a `lea` made: long mode's tables count from it. */
            let made = -1;
            table.found = false;
            run.count = 0;
            for (let at = block; ;)
            {
                const mark = isCode(at) ? known[at - from] : WALKED;
                if (mark & WALKED && !(mark & OPEN && made >= 0) || at !== block && mark & BLOCK)
                {
                    if (at !== block && isCode(at))
                    {
                        known[at - from] |= mark & BLOCK ? 0 : BLOCK | SPLIT;
                        edge(block, at);
                    }
                    break;
                }
                const decoded = decodeScratch(read, at + base, mode);
                if ('refused' in decoded)
                {
                    break;
                }
                const { op, operands, length, faults, cc } = decoded;
                const next = at + length;
                known[at - from] = known[at - from] & ~OPEN | WALKED;
                run.push(at);
                const [target, source] = operands;
                if (op === 'lea' && (source.rip || wide && (source.base ?? -1) < 0
                    && (source.index ?? -1) < 0))
                {
                    made = Number(source.disp) - base;
                }
                else if (op === 'mov' || op === 'movsxd')
                {
                    if (source?.kind === 'mem' && (source.index ?? -1) >= 0)
                    {
                        noteTable(source);
                    }
                }
                if (op === 'jmp' && target.kind === 'rel')
                {
                    const way = Number(target.target) - base;
                    // A jump to another function's start is a call that does not come back.
                    if (way === first || !isCode(way) || !(known[way - from] & START))
                    {
                        ways.push(way);
                        edge(block, way);
                    }
                    break;
                }
                if (op === 'jmp')
                {
                    if (target.kind === 'mem')
                    {
                        noteTable(target);
                    }
                    const followed = table.found && (table.base < 0
                        ? followTable(table.disp - base, table.scale, -1, block)
                        : made >= 0 && followTable(made + table.disp, table.scale,
                            table.scale === 4 ? made : -1, block));
                    if (!followed && wide)
                    {
                        // Walked again by a way in that brings the table's address with it.
                        for (let k = 0; k < run.count; k++)
                        {
                            known[run.words[k] - from] |= OPEN;
                        }
                    }
                    break;
                }
                if (op === 'call')
                {
                    // A call of what follows it reads its own address: no function.
                    if (target.kind === 'rel' && Number(target.target) - base !== next)
                    {
                        start(Number(target.target) - base);
                    }
                    edge(block, next);
                    if (!isCode(next) || known[next - from] & (BLOCK | WALKED))
                    {
                        if (isCode(next) && !(known[next - from] & BLOCK))
                        {
                            known[next - from] |= BLOCK | SPLIT;
                        }
                        break;
                    }
                    known[next - from] |= BLOCK;
                    block = next;
                    at = next;
                    continue;
                }
                if (op === 'ret' || faults === 'halt' || faults === 'invalid')
                {
                    break;
                }
                if (cc !== undefined && op.startsWith('j') || op.startsWith('loop')
                    || op === 'jecxz')
                {
                    const way = Number(target.target) - base;
                    ways.push(way);
                    ways.push(next);
                    edge(block, way);
                    edge(block, next);
                    break;
                }
                at = next;
            }
        }
    };
    let walked = 0;
    const drain = ()=>{
        while (walked < functions.count)
        {
            walk(functions.words[walked++]);
        }
    };
    for (const at of image.entries)
    {
        start(at);
    }
    drain();
    // In the code's order: what the first of two walks into, the second is a label of.
    const named = new Numbers();
    for (const at of image.pointers)
    {
        const target = pointed(at);
        if (target >= 0)
        {
            named.push(target);
        }
    }
    for (const target of named.words.subarray(0, named.count).sort())
    {
        if (!(known[target - from] & (BLOCK | WALKED)))
        {
            start(target);
            drain();
        }
    }
    return blocksOf(known, from, edges);
}

/** Whether a block's marks say a function starts there. @param {number} marks */
export const isStart = marks=>(marks & START) !== 0;
/** Whether they say it lies on a loop of its function. @param {number} marks */
export const isLooped = marks=>(marks & LOOPED) !== 0;

/**
 * The blocks marked in `known`, and which of them lie on a loop.
 *
 * @param {Uint8Array} known  by byte from `from` on @param {number} from @param {Numbers} edges
 */
function blocksOf(known, from, edges){
    let count = 0;
    for (let i = 0; i < known.length; i++)
    {
        count += known[i] >>> 2 & 1;
    }
    const blocks = new Int32Array(count);
    const marks = new Uint8Array(count);
    /** By block, the block its function starts at: the last start at or before it. */
    const owner = new Int32Array(count);
    for (let i = 0, k = 0, last = -1; i < known.length; i++)
    {
        if (known[i] & BLOCK)
        {
            last = known[i] & START ? k : last;
            owner[k] = last;
            blocks[k] = from + i;
            marks[k++] = known[i];
        }
    }
    const { heads, next, to } = edgesOf(blocks, marks, edges);
    markLoops({ owner, heads, next, to }, marks);
    return { blocks, marks };
}

/** The index of `at` in the ascending `blocks`, or -1.
 * @param {Int32Array} blocks @param {number} at */
function indexOf(blocks, at){
    let low = 0;
    let high = blocks.length - 1;
    while (low <= high)
    {
        const mid = low + high >>> 1;
        if (blocks[mid] === at)
        {
            return mid;
        }
        if (blocks[mid] < at)
        {
            low = mid + 1;
        }
        else
        {
            high = mid - 1;
        }
    }
    return -1;
}

/**
 * The edges as a list a block, by index: `heads` its first plus one, `next` the one after.
 *
 * @param {Int32Array} blocks @param {Uint8Array} marks @param {Numbers} edges
 */
function edgesOf(blocks, marks, { words, count }){
    const heads = new Int32Array(blocks.length);
    const next = new Int32Array(count / 2 + blocks.length + 1);
    const to = new Int32Array(next.length);
    let made = 0;
    /** @param {number} a @param {number} b */
    const add = (a, b)=>{
        to[++made] = b;
        next[made] = heads[a];
        heads[a] = made;
    };
    for (let k = 0; k < count; k += 2)
    {
        const a = indexOf(blocks, words[k]);
        const b = indexOf(blocks, words[k + 1]);
        if (a >= 0 && b >= 0)
        {
            add(a, b);
        }
    }
    // A way into a walked run cut it there: the run's end is the later part's, and the
    // earlier goes on into it.
    for (let k = 1; k < blocks.length; k++)
    {
        if (marks[k] & SPLIT)
        {
            heads[k] = heads[k - 1];
            heads[k - 1] = 0;
            add(k - 1, k);
        }
    }
    return { heads, next, to };
}

/**
 * Marks the blocks on a loop: the strong components of more than one block, and a block that
 * goes to itself (Tarjan's walk, its stack a row of numbers).
 *
 * @param {{ owner: Int32Array, heads: Int32Array, next: Int32Array, to: Int32Array }} graph
 * @param {Uint8Array} marks
 */
function markLoops({ owner, heads, next, to }, marks){
    const count = owner.length;
    const order = new Int32Array(count);
    const low = new Int32Array(count);
    const cursor = Int32Array.from(heads);
    const parent = new Int32Array(count).fill(-1);
    const open = new Int32Array(count);
    let opened = 0;
    let met = 0;
    for (let root = 0; root < count; root++)
    {
        for (let at = order[root] === 0 ? root : -1; at >= 0;)
        {
            if (order[at] === 0)
            {
                order[at] = low[at] = ++met;
                open[opened++] = at;
            }
            const way = cursor[at];
            if (way !== 0)
            {
                cursor[at] = next[way];
                const other = to[way];
                if (owner[other] !== owner[at])
                {
                    continue;
                }
                if (other === at)
                {
                    marks[at] |= LOOPED;
                }
                else if (order[other] === 0)
                {
                    parent[other] = at;
                    at = other;
                }
                else if (order[other] > 0)
                {
                    low[at] = Math.min(low[at], order[other]);
                }
                continue;
            }
            const up = parent[at];
            if (low[at] === order[at])
            {
                const several = open[opened - 1] !== at;
                for (let one = -1; one !== at;)
                {
                    one = open[--opened];
                    // Closed: an edge into it from elsewhere is no way back.
                    order[one] = -1;
                    marks[one] |= several ? LOOPED : 0;
                }
            }
            else if (up >= 0)
            {
                low[up] = Math.min(low[up], low[at]);
            }
            at = up;
        }
    }
}
