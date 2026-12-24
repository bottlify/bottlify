/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A Windows image as a scan reads it (`scan.js`): which of its sections hold code and which
 * may hold pointers into it, and what it names as entries - its own, its exports, x64's
 * unwind table - and its relocations. Read from the image laid out in memory, at any base.
 * An image cut short or made wrong names less, and is never refused: a scan is a hint.
 */

const EXPORTS = 0, UNWIND = 3, RELOCATIONS = 5;
const CODE = 0x20000000, DISCARDED = 0x02000000, DATA = 0x40;
/** A relocation of a whole pointer, 32 bits and 64. */
const HIGHLOW = 3, DIR64 = 10;
/** An unwind record that goes on from another: a function's later part. */
const CHAINED = 4;
/** The most sections an image may have. */
const SECTIONS_MOST = 96;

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
            /** Where the file's bytes end: past them it is zeros, and points at nothing. */
            stored: Math.min(size, start + Math.min(bytes, stored)),
            // What the loader throws away, relocations among it, holds no pointer of the program's.
            data: (flags & DATA) !== 0 && (flags & (CODE | DISCARDED)) === 0 });
    }
    return {
        bits: /** @type {32 | 64} */ (wide ? 64 : 32),
        size,
        entry: view.getUint32(optional + 16, true),
        sections: sections.filter(({ start, end })=>start < end)
            .sort((a, b)=>a.start - b.start),
        /** A directory's place and length. @param {number} index @returns {[number, number]} */
        directory: index=>(index < count && directories + index * 8 + 8 <= head.length
            ? [view.getUint32(directories + index * 8, true),
                view.getUint32(directories + index * 8 + 4, true)] : [0, 0]),
    };
}

/**
 * The image laid out in `bytes` at `base`, for `scanCode`; null where it is none or has no code.
 *
 * @param {Uint8Array} bytes  a part never read may be left zero (`headOf`'s sections say which)
 * @param {number} base
 * @returns {import('./scan.js').ScannedImage | null}
 */
export function imageIn(bytes, base){
    const head = headOf(bytes);
    const code = head?.sections.filter(one=>one.code) ?? [];
    if (head === null || code.length === 0)
    {
        return null;
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    /** A number at `at`, 0 past the image's end. @param {number} at */
    const word = at=>(at >= 0 && at + 4 <= bytes.length ? view.getUint32(at, true) : 0);
    const wide = head.bits === 64;
    const [exports] = head.directory(EXPORTS);
    const [unwind, unwindBytes] = head.directory(UNWIND);
    const entries = [head.entry];
    const unwindEnd = wide && unwind > 0 ? Math.min(bytes.length, unwind + unwindBytes) : 0;
    for (let at = unwind; at + 12 <= unwindEnd; at += 12)
    {
        if (((bytes[word(at + 8)] ?? 0) >>> 3 & CHAINED) === 0)
        {
            entries.push(word(at));
        }
    }
    const names = exports > 0 ? word(exports + 28) : 0;
    const most = Math.min(names > 0 ? word(exports + 20) : 0, bytes.length >>> 2);
    for (let i = 0; i < most; i++)
    {
        entries.push(word(names + i * 4));
    }
    const pointers = relocationsIn(bytes, head.directory(RELOCATIONS));
    const relocated = pointers.length > 0;
    if (!relocated)
    {
        const step = wide ? 8 : 4;
        for (const { start, stored } of head.sections.filter(one=>one.data))
        {
            for (let at = Math.ceil(start / step) * step; at + step <= stored; at += step)
            {
                pointers.push(at);
            }
        }
    }
    return { bytes, base, bits: head.bits,
        code: code.map(({ start, end })=>/** @type {[number, number]} */ ([start, end])),
        entries, pointers, relocated };
}

/**
 * The places the image's relocations name as whole pointers.
 *
 * @param {Uint8Array} bytes @param {[number, number]} directory
 */
function relocationsIn(bytes, [start, length]){
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    /** @type {number[]} */
    const places = [];
    const end = start > 0 ? Math.min(bytes.length, start + length) : 0;
    for (let at = start; at + 8 <= end;)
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
                places.push(page + (entry & 0xfff));
            }
        }
        at += block;
    }
    return places;
}
