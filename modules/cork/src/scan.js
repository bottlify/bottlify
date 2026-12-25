/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * scan - where an image's functions and blocks start, and which blocks lie on a loop of their
 * function, known before it runs. A hint of what to form together: wrong or missing, the code
 * runs the same.
 *
 * It walks from the entries the image names along jumps, calls and switch tables, then from
 * what its data points at: a start known only so is weak, as data may point at data. All it
 * finds is a mark on a byte of the code and an edge in a flat list.
 */

import { decodeScratch, isX87Opcode, MODE_64 } from './decode/decoder.js';
import { stackEffect } from './emit/x87-stack.js';
import { OWN_ROOM, doneWith, taken, takenWords } from './scan-room.js';

/** @typedef {import('./scan-room.js').Room} Room */

/**
 * An image's code as a scan reads it, every address an offset into the image: `laid` the parts
 * read, `base` what its own pointers count from, `code` its executable ranges in order,
 * `entries` where code is known to start, `pointers` where a pointer may lie, in order, and
 * `relocated` whether those are all there are, and not every word of its data.
 *
 * @typedef {{ laid: import('./image.js').Laid, base: number, bits: 32 | 64,
 *     code: [number, number][], entries: Iterable<number>, pointers: Int32Array,
 *     relocated: boolean }} ScannedImage
 */

/** What is known of a byte of the code: an instruction starts here and its run is walked; an
 * instruction reads or writes it, so it is data; a block, a function; a block that a way into
 * a walked run made; one on a loop, of a block's marks, and of a byte's an instruction on the
 * x87 stack or its registers as MMX; what data points at; a start known by that alone. */
const WALKED = 1, DATA = 2, BLOCK = 4, START = 8, SPLIT = 16, LOOPED = 32, NAMED = 64, WEAK = 128;
const X87 = LOOPED;
/** Of a function's start among the marks: it has such an instruction of its own. */
const ON_X87 = DATA;
/** Turns of a plain loop between two steps: a few milliseconds of them at most, before the
 * engine has compiled it. */
const STEP = 0x7ff;
/** Instructions decoded in one step: about a millisecond of them. */
const DECODES = 1024;
/** The most entries of one switch table. */
const TABLE_MOST = 1024;

/** How many numbers a piece of a row holds, as a shift. */
const PIECE = 14;
/** Pieces kept ahead of the rows: more than one instruction can fill, a table's ways and all. */
const AHEAD = 4;

/** Numbers in a row that grows by a piece of `spare`'s: one that doubled held a step for its
 * copy. */
class Numbers {
    /** @type {Int32Array[]} */
    pieces = [];
    count = 0;

    /** @param {Int32Array[]} spare */
    constructor(spare){
        this.spare = spare;
    }

    /** @param {number} value */
    push(value){
        const piece = this.count >>> PIECE;
        if (piece === this.pieces.length)
        {
            this.pieces.push(/** @type {Int32Array} */ (this.spare.pop()));
        }
        this.pieces[piece][this.count++ & (1 << PIECE) - 1] = value;
    }

    /** @param {number} k  below `count` */
    at(k){
        return this.pieces[k >>> PIECE][k & (1 << PIECE) - 1];
    }

    pop(){
        return this.at(--this.count);
    }
}

/** Whether an instruction reads or moves the x87 stack, or its registers as MMX.
 * @param {import('./decode/decoder.js').Instruction} instruction */
const onX87 = instruction=>isX87Opcode(instruction.opcode) || stackEffect(instruction) !== 0;

/**
 * Notes in `table` where a jump through a register or memory may read its target.
 *
 * @param {{ base: number, disp: number, scale: number, found: boolean }} table
 * @param {import('./decode/decoder.js').Operand | undefined} operand
 */
function noteTable(table, operand){
    table.found = operand?.kind === 'mem' && (operand.index ?? -1) >= 0
        && (operand.scale === 4 || operand.scale === 8);
    if (table.found)
    {
        const { base = -1, disp = 0, scale = 0 } = /** @type {NonNullable<typeof operand>} */ (
            operand);
        Object.assign(table, { base, disp, scale });
    }
}

/** An image's blocks in order, each an offset, and beside each its marks (`isStart`, `isWeak`,
 * `isLooped`). @typedef {{ blocks: Int32Array, marks: Uint8Array }} ScannedCode */

/**
 * The code of `image`, scanned, all at once.
 *
 * @param {ScannedImage} image
 * @returns {ScannedCode}
 */
export function scanCode(image){
    const steps = scanSteps(image);
    for (;;)
    {
        const { done, value } = steps.next();
        if (done)
        {
            return value;
        }
    }
}

/**
 * The same a step at a time: one function walked, or as much of a pass over all of them.
 *
 * @param {ScannedImage} image @param {Room} [room]
 * @returns {Generator<'room' | undefined, ScannedCode, void>}
 */
export function *scanSteps(image, room = OWN_ROOM){
    const { laid, base, bits, code } = image;
    const wide = bits === 64;
    const mode = wide ? MODE_64 : undefined;
    const from = code[0]?.[0] ?? 0;
    const to = code[code.length - 1]?.[1] ?? 0;
    const known = yield* taken(room, to - from);
    /** @param {number} at */
    const isCode = at=>at >= from && at < to && (code.length === 1
        || code.some(([start, end])=>at >= start && at < end));
    const read = (/** @type {number} */ address)=>laid.byte(address - base);
    /** The offset a pointer at `at` names, or -1. @param {number} at */
    const pointed = at=>{
        const target = laid.word(at) + (wide ? laid.word(at + 4) * 2 ** 32 : 0) - base;
        return isCode(target) ? target : -1;
    };
    /** Where the image's relocations say a pointer is: a table ends where they do. */
    const relocations = image.relocated ? image.pointers : null;

    /** @type {Int32Array[]} */
    const spare = [];
    const restock = function *(){
        while (spare.length < AHEAD)
        {
            spare.push(yield* takenWords(room, 1 << PIECE));
        }
    };
    const functions = new Numbers(spare);
    const ways = new Numbers(spare);
    /** Edges between blocks as pairs, from and to. */
    const edges = new Numbers(spare);
    /** @param {number} a @param {number} b */
    const edge = (a, b)=>{
        edges.push(a);
        edges.push(b);
    };
    /** The marks of a start: what a weak one calls is as weak. */
    let found = START;
    /** @param {number} at */
    const start = at=>{
        if (isCode(at) && !(known[at - from] & START))
        {
            known[at - from] |= found;
            functions.push(at);
        }
    };
    /** A switch's tables lie between functions, and relocations point at them as at any.
     * @param {import('./decode/decoder.js').Operand | undefined} operand */
    const noteData = operand=>{
        const at = operand?.kind === 'mem' && (!wide || operand.rip)
            ? Number(operand.disp) - base : -1;
        if (isCode(at))
        {
            known[at - from] |= DATA;
        }
    };
    const tables = new Set();
    const table = { base: -1, disp: 0, scale: 0, found: false };
    /** By register, the last address a `lea` of the function made: long mode's tables count
     * from one, which a loop's switch has made before the loop. */
    const made = new Float64Array(16);
    let decodes = 0;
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
            if (i > 0 && tables.has(slot) || !laid.has(slot, step)
                || origin < 0 && relocations !== null && indexOf(relocations, slot) < 0)
            {
                break;
            }
            const target = origin < 0 ? pointed(slot) : (laid.word(slot) | 0) + origin;
            if (!isCode(target))
            {
                break;
            }
            tables.add(at);
            ways.push(target);
            edge(block, target);
        }
    };

    /**
     * Walks the blocks of the function at `first`, a large one in several steps.
     * @param {number} first @returns {Generator<'room' | undefined, void, void>}
     */
    const walk = function *(first){
        ways.push(first);
        made.fill(-1);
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
            table.found = false;
            for (let at = block; ;)
            {
                const mark = isCode(at) ? known[at - from] : WALKED;
                if (mark & WALKED || at !== block && mark & BLOCK)
                {
                    if (at !== block && isCode(at))
                    {
                        known[at - from] |= mark & BLOCK ? 0 : BLOCK | SPLIT;
                        edge(block, at);
                    }
                    break;
                }
                if (++decodes % DECODES === 0)
                {
                    yield;
                }
                if (spare.length < AHEAD)
                {
                    yield* restock();
                }
                const decoded = decodeScratch(read, at + base, mode);
                if ('refused' in decoded)
                {
                    break;
                }
                const { op, operands, length, faults, cc } = decoded;
                const next = at + length;
                known[at - from] |= WALKED | (onX87(decoded) ? X87 : 0);
                const [target, source] = operands;
                if (op !== 'lea')
                {
                    noteData(target);
                    noteData(source);
                }
                if (op === 'lea' && (source.rip || wide && (source.base ?? -1) < 0
                    && (source.index ?? -1) < 0))
                {
                    made[target.reg ?? 0] = Number(source.disp) - base;
                }
                else if (op === 'mov' || op === 'movsxd')
                {
                    if (source?.kind === 'mem' && (source.index ?? -1) >= 0)
                    {
                        noteTable(table, source);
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
                        noteTable(table, target);
                    }
                    if (table.found && table.base < 0)
                    {
                        followTable(table.disp - base, table.scale, -1, block);
                    }
                    else if (table.found && wide && made[table.base] >= 0)
                    {
                        const origin = made[table.base];
                        followTable(origin + table.disp, table.scale,
                            table.scale === 4 ? origin : -1, block);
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
    for (const at of image.entries)
    {
        yield* restock();
        start(at);
    }
    for (; walked < functions.count; walked++)
    {
        yield* walk(functions.at(walked));
        yield;
    }
    for (let i = 0; i < image.pointers.length; i++)
    {
        const target = pointed(image.pointers[i]);
        if (target >= 0)
        {
            known[target - from] |= NAMED;
        }
        if ((i & STEP) === STEP)
        {
            yield;
        }
    }
    // In the code's order: what the first of two walks into, the second is a label of.
    found = START | WEAK;
    yield* restock();
    for (let i = 0; i < known.length; i++)
    {
        if ((known[i] & (NAMED | DATA | BLOCK | WALKED)) === NAMED)
        {
            start(from + i);
        }
        for (; walked < functions.count; walked++)
        {
            yield* walk(functions.at(walked));
            yield;
        }
        if ((i & STEP) === STEP)
        {
            yield;
        }
    }
    // The largest tables make room for the rest: the image's bytes, then the marks on them.
    laid.parts.forEach(({ bytes })=>doneWith(room, bytes));
    doneWith(room, image.pointers);
    return yield* blocksOf(known, from, edges, room);
}

/** Whether a block's marks say a function starts there. @param {number} marks */
export const isStart = marks=>(marks & START) !== 0;
/** Whether that start is known only by data that points at it. @param {number} marks */
export const isWeak = marks=>(marks & WEAK) !== 0;
/** Whether a function's start has them say it is on the x87 stack itself, not by a callee.
 * @param {number} marks */
export const hasX87 = marks=>(marks & ON_X87) !== 0;
/** Whether they say it lies on a loop of its function. @param {number} marks */
export const isLooped = marks=>(marks & LOOPED) !== 0;

/**
 * The blocks marked in `known`, and which of them lie on a loop.
 *
 * @param {Uint8Array} known  by byte from `from` on @param {number} from @param {Numbers} edges
 * @param {Room} room @returns {Generator<'room' | undefined, ScannedCode, void>}
 */
function *blocksOf(known, from, edges, room){
    let count = 0;
    for (let i = 0; i < known.length; i++)
    {
        count += known[i] >>> 2 & 1;
        if ((i & STEP) === STEP)
        {
            yield;
        }
    }
    const blocks = yield* takenWords(room, count);
    const marks = yield* taken(room, count);
    /** By block, the block its function starts at: the last start at or before it. */
    const owner = yield* takenWords(room, count);
    for (let i = 0, k = 0, last = -1; i < known.length; i++)
    {
        if (known[i] & BLOCK)
        {
            last = known[i] & START ? k : last;
            owner[k] = last;
            blocks[k] = from + i;
            marks[k++] = known[i] & ~(X87 | ON_X87);
        }
        if (known[i] & X87 && last >= 0)
        {
            marks[last] |= ON_X87;
        }
        if ((i & STEP) === STEP)
        {
            yield;
        }
    }
    doneWith(room, known);
    const { heads, next, to } = yield* edgesOf(blocks, marks, edges, room);
    yield* markLoops({ owner, heads, next, to }, marks, room);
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
 * @param {Room} room
 * @returns {Generator<'room' | undefined,
 *     { heads: Int32Array, next: Int32Array, to: Int32Array }, void>}
 */
function *edgesOf(blocks, marks, edges, room){
    const { count } = edges;
    const heads = yield* takenWords(room, blocks.length);
    const next = yield* takenWords(room, count / 2 + blocks.length + 1);
    const to = yield* takenWords(room, next.length);
    let made = 0;
    /** @param {number} a @param {number} b */
    const add = (a, b)=>{
        to[++made] = b;
        next[made] = heads[a];
        heads[a] = made;
    };
    for (let k = 0; k < count; k += 2)
    {
        const a = indexOf(blocks, edges.at(k));
        const b = indexOf(blocks, edges.at(k + 1));
        if (a >= 0 && b >= 0)
        {
            add(a, b);
        }
        if ((k & STEP) === STEP - 1)
        {
            yield;
        }
    }
    edges.pieces.forEach(piece=>doneWith(room, piece));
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
 * @param {Uint8Array} marks @param {Room} room
 * @returns {Generator<'room' | undefined, void, void>}
 */
function *markLoops({ owner, heads, next, to }, marks, room){
    const count = owner.length;
    const order = yield* takenWords(room, count);
    const low = yield* takenWords(room, count);
    // Each block's next way, taken from its first on: the lists are read once.
    const cursor = heads;
    const parent = (yield* takenWords(room, count)).fill(-1);
    const open = yield* takenWords(room, count);
    let opened = 0;
    let met = 0;
    for (let root = 0; root < count; root++)
    {
        if ((root & STEP) === STEP)
        {
            yield;
        }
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
