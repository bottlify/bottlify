/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A Windows image as a scan reads it (`scan.js`): which of its sections hold code and which
 * may hold pointers into it, and what it names as entries - its own, its exports, x64's
 * unwind table - and its relocations. Laid out from the image's file (`imageSteps`), the
 * parts a scan reads alone, so the answer is the same wherever a process loads it.
 * An image cut short or made wrong names less, and is never refused: a scan is a hint.
 */

import { OWN_ROOM, taken, takenWords } from './scan-room.js';

/** @typedef {import('./scan-room.js').Room} Room */

const EXPORTS = 0, RESOURCES = 2, UNWIND = 3, RELOCATIONS = 5;
const CODE = 0x20000000, DISCARDED = 0x02000000, DATA = 0x40;
/** A relocation of a whole pointer, 32 bits and 64. */
const HIGHLOW = 3, DIR64 = 10;
/** An unwind record that goes on from another: a function's later part. */
const CHAINED = 4;
/** The most sections an image may have. */
const SECTIONS_MOST = 96;
/** What of a file is read for its headers, and in one step for the rest. */
const HEADERS = 0x2000, PIECE = 0x10000;
/** Unwind records read in one. */
const STEP = 0x400;

/**
 * Where an image's parts lie, by its headers; null where they are no image's.
 *
 * @param {Uint8Array} head  the image from its start, its headers at least
 */
export function headOf(head){
    const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const pe = head.length < 0x40 ? -1 : view.getUint32(0x3c, true);
    if (pe < 0 || view.getUint16(0, true) !== 0x5a4d || pe + 24 > head.length
        || view.getUint32(pe, true) !== 0x4550)
    {
        return null;
    }
    const optional = pe + 24;
    const table = optional + view.getUint16(pe + 20, true);
    if (optional + 112 > head.length)
    {
        return null;
    }
    const wide = view.getUint16(optional, true) === 0x20b;
    const directories = optional + (wide ? 112 : 96);
    const count = view.getUint32(directories - 4, true);
    const size = view.getUint32(optional + 56, true);
    /** A directory's place and length. @param {number} index @returns {[number, number]} */
    const directory = index=>(index < count && directories + index * 8 + 8 <= head.length
        ? [view.getUint32(directories + index * 8, true),
            view.getUint32(directories + index * 8 + 4, true)] : [0, 0]);
    const [resources] = directory(RESOURCES);
    const sections = [];
    const most = Math.min(SECTIONS_MOST, view.getUint16(pe + 6, true));
    for (let i = 0; i < most && table + (i + 1) * 40 <= head.length; i++)
    {
        const at = table + i * 40;
        const start = view.getUint32(at + 12, true);
        const stored = view.getUint32(at + 16, true);
        const bytes = view.getUint32(at + 8, true) || stored;
        const flags = view.getUint32(at + 36, true);
        sections.push({ start, end: Math.min(size, start + bytes), code: (flags & CODE) !== 0,
            /** Where in the file its bytes begin. */
            offset: view.getUint32(at + 20, true),
            /** Where the file's bytes end: past them it is zeros, and points at nothing. */
            stored: Math.min(size, start + Math.min(bytes, stored)),
            // What the loader throws away, relocations among it, holds no pointer of the
            // program's, and nor do its pictures and texts.
            data: (flags & DATA) !== 0 && (flags & (CODE | DISCARDED)) === 0
                && (resources === 0 || start !== resources) });
    }
    return {
        bits: /** @type {32 | 64} */ (wide ? 64 : 32),
        size,
        base: wide ? view.getUint32(optional + 24, true)
            + view.getUint32(optional + 28, true) * 2 ** 32 : view.getUint32(optional + 28, true),
        entry: view.getUint32(optional + 16, true),
        sections: sections.filter(({ start, end })=>start < end)
            .sort((a, b)=>a.start - b.start),
        directory,
    };
}

/**
 * The image of a file for `scanSteps`, at the base it asks for; null where the file is none or
 * has no code. A step reads a piece of the file at most, and yields 'later' where its bytes
 * are not here: gone on with, it asks for them again.
 *
 * @param {(offset: number, into: Uint8Array) => boolean} read  the file's bytes at an offset,
 *     zeros past its end, or false
 * @param {Room} [room]
 * @returns {Generator<'later' | 'room' | undefined, import('./scan.js').ScannedImage | null, void>}
 */
export function *imageSteps(read, room = OWN_ROOM){
    const headers = yield* taken(room, HEADERS);
    while (!read(0, headers))
    {
        yield 'later';
    }
    const head = headOf(headers);
    if (head === null)
    {
        return null;
    }
    // A table may lie in any section: one with code or data, or the relocations' own.
    const [relocations] = head.directory(RELOCATIONS);
    const parts = head.sections.filter(({ code, data, start, end })=>code || data
        || relocations >= start && relocations < end);
    const laid = new Laid();
    for (const { start, stored, offset } of parts)
    {
        const bytes = yield* taken(room, stored - start);
        for (let at = 0; at < bytes.length; at += PIECE)
        {
            const piece = bytes.subarray(at, at + PIECE);
            while (!read(offset + at, piece))
            {
                yield 'later';
            }
            yield;
        }
        laid.add(start, bytes);
    }
    return yield* imageOf(head, laid, room);
}

/** @typedef {{ start: number, bytes: Uint8Array, view: DataView }} Part */

/** The parts of an image a scan reads, each by its place in it; zeros anywhere else. */
export class Laid {
    /** @type {Part[]} */
    parts = [];
    /** The part read last, where the next read mostly lies too. @type {Part} */
    last = { start: 0, bytes: new Uint8Array(0), view: new DataView(new ArrayBuffer(0)) };

    /** @param {number} start @param {Uint8Array} bytes */
    add(start, bytes){
        this.parts.push({ start, bytes,
            view: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength) });
    }

    /** Whether `length` bytes at `at` lie in one part, which is then `last`.
     * @param {number} at @param {number} length */
    has(at, length){
        const inside = (/** @type {Part} */ { start, bytes })=>at >= start
            && at + length <= start + bytes.length;
        if (inside(this.last))
        {
            return true;
        }
        const part = this.parts.find(inside);
        this.last = part ?? this.last;
        return part !== undefined;
    }

    /** @param {number} at */
    byte(at){
        const { start, bytes } = this.last;
        return at >= start && at < start + bytes.length ? bytes[at - start]
            : this.has(at, 1) ? this.last.bytes[at - this.last.start] : 0;
    }

    /** Four bytes. @param {number} at */
    word(at){
        return this.has(at, 4) ? this.last.view.getUint32(at - this.last.start, true) : 0;
    }
}

/**
 * What a scan reads of the image `head` describes, its parts in `laid`; null where it has no
 * code.
 *
 * @param {NonNullable<ReturnType<typeof headOf>>} head @param {Laid} laid
 * @param {Room} room
 * @returns {Generator<'room' | undefined, import('./scan.js').ScannedImage | null, void>}
 */
function *imageOf(head, laid, room){
    // Code the file has no bytes of is unpacked as the program runs: nothing is known of it.
    const code = head.sections.filter(one=>one.code && one.stored > one.start);
    if (code.length === 0)
    {
        return null;
    }
    const wide = head.bits === 64;
    const [exports] = head.directory(EXPORTS);
    const [unwind, unwindBytes] = head.directory(UNWIND);
    const entries = [head.entry];
    const unwindEnd = wide && unwind > 0 ? unwind + unwindBytes : 0;
    for (let at = unwind; at + 12 <= unwindEnd && laid.has(at, 12); at += 12)
    {
        const start = laid.word(at);
        if ((laid.byte(laid.word(at + 8)) >>> 3 & CHAINED) === 0)
        {
            entries.push(start);
        }
        if ((at - unwind) / 12 % STEP === 0)
        {
            yield;
        }
    }
    const names = exports > 0 ? laid.word(exports + 28) : 0;
    const most = names > 0 ? laid.word(exports + 20) : 0;
    for (let i = 0; i < most && laid.has(names + i * 4, 4); i++)
    {
        entries.push(laid.word(names + i * 4));
    }
    yield;
    const places = yield* relocationsIn(laid, head.directory(RELOCATIONS), room);
    yield;
    const relocated = places.length > 0;
    const pointers = relocated ? places
        : yield* wordsOf(head.sections.filter(one=>one.data), wide ? 8 : 4, room);
    return { laid, base: head.base, bits: head.bits,
        code: code.map(({ start, stored })=>/** @type {[number, number]} */ ([start, stored])),
        entries, pointers, relocated };
}

/**
 * Every word of `step` bytes the file stores in `sections`.
 *
 * @param {{ start: number, stored: number }[]} sections @param {number} step
 * @param {Room} room @returns {Generator<'room', Int32Array, void>}
 */
function *wordsOf(sections, step, room){
    const runs = sections.map(({ start, stored })=>{
        const first = Math.ceil(start / step) * step;
        return { first, count: Math.max(0, Math.floor((stored - first) / step)) };
    });
    const places = yield* takenWords(room, runs.reduce((sum, { count })=>sum + count, 0));
    let k = 0;
    for (const { first, count } of runs)
    {
        for (let i = 0; i < count; i++)
        {
            places[k++] = first + i * step;
        }
    }
    return places;
}

/**
 * The places the image's relocations name as whole pointers, in order.
 *
 * @param {Laid} laid @param {[number, number]} directory @param {Room} room
 * @returns {Generator<'room', Int32Array, void>}
 */
function *relocationsIn(laid, [start, length], room){
    if (start === 0 || !laid.has(start, 8))
    {
        return new Int32Array(0);
    }
    const { view, bytes, start: from } = laid.last;
    const end = Math.min(bytes.length, start + length - from);
    // Two bytes an entry at most, whatever the blocks say of themselves.
    const places = yield* takenWords(room, Math.max(0, end - (start - from)) >>> 1);
    let count = 0;
    let ordered = true;
    for (let at = start - from; at + 8 <= end;)
    {
        const page = view.getUint32(at, true);
        const block = view.getUint32(at + 4, true);
        if (block < 8)
        {
            break;
        }
        for (let k = at + 8; k + 2 <= Math.min(end, at + block); k += 2)
        {
            const entry = view.getUint16(k, true);
            if (entry >>> 12 === HIGHLOW || entry >>> 12 === DIR64)
            {
                places[count] = page + (entry & 0xfff);
                ordered &&= count === 0 || places[count] >= places[count - 1];
                count++;
            }
        }
        at += block;
    }
    const told = places.subarray(0, count);
    return ordered ? told : told.sort();
}
