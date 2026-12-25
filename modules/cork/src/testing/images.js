/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * images - Windows images as files, made from their sections' bytes, for the tests of what is
 * read of one before it runs (`image.js`, `scan.js`).
 */

const CODE = 0x60000020, DATA = 0x40000040, DROPPED = 0x42000040;
const FILE_STEP = 0x200;

/** @param {number} value @param {number} [bytes] */
export const little = (value, bytes = 4)=>Array.from({ length: bytes }, (_, i)=>
    Math.floor(value / 2 ** (8 * i)) & 0xff);

/**
 * @typedef {{ at: number, bytes: ArrayLike<number>, code?: boolean, dropped?: boolean,
 *     size?: number }} Section  by its place in the image; `size` where memory has more
 * @param {{ bits: 32 | 64, base: number, entry: number, sections: Section[],
 *     directories?: Record<number, [number, number]> }} of
 * @returns {Uint8Array}
 */
export function imageFile({ bits, base, entry, sections, directories = {} }){
    const wide = bits === 64;
    const optional = wide ? 112 : 96;
    const last = sections[sections.length - 1];
    const starts = [0x400];
    for (const { bytes } of sections)
    {
        starts.push(Math.ceil((starts[starts.length - 1] + bytes.length) / FILE_STEP)
            * FILE_STEP);
    }
    const file = new Uint8Array(starts[starts.length - 1]);
    const view = new DataView(file.buffer);
    file.set([0x4d, 0x5a]);
    view.setUint32(0x3c, 0x40, true);
    view.setUint32(0x40, 0x4550, true);
    view.setUint16(0x46, sections.length, true);
    view.setUint16(0x54, optional + 128, true);
    const head = 0x58;
    view.setUint16(head, wide ? 0x20b : 0x10b, true);
    view.setUint32(head + 16, entry, true);
    file.set(little(base, wide ? 8 : 4), head + (wide ? 24 : 28));
    view.setUint32(head + 56, last.at + Math.max(last.bytes.length, last.size ?? 0), true);
    view.setUint32(head + optional - 4, 16, true);
    for (const [index, [at, length]] of Object.entries(directories))
    {
        view.setUint32(head + optional + Number(index) * 8, at, true);
        view.setUint32(head + optional + Number(index) * 8 + 4, length, true);
    }
    sections.forEach(({ at, bytes, code, dropped, size }, i)=>{
        const row = head + optional + 128 + i * 40;
        view.setUint32(row + 8, size ?? bytes.length, true);
        view.setUint32(row + 12, at, true);
        view.setUint32(row + 16, bytes.length, true);
        view.setUint32(row + 20, starts[i], true);
        view.setUint32(row + 36, code ? CODE : dropped ? DROPPED : DATA, true);
        file.set(bytes, starts[i]);
    });
    return file;
}

/** A file read by offset, zeros past its end. @param {Uint8Array} file */
export const readerOf = file=>(/** @type {number} */ offset, /** @type {Uint8Array} */ into)=>{
    into.fill(0);
    into.set(file.subarray(offset, offset + into.length));
    return true;
};

/** Steps run to their end. @template T @param {Generator<any, T, void>} steps @returns {T} */
export function finish(steps){
    for (;;)
    {
        const { done, value } = steps.next();
        if (done)
        {
            return value;
        }
    }
}
