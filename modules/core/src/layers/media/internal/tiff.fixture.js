/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * TIFF files for tests: each image's tags as its caller says them, its data in one strip or one a
 * plane, in either order of bytes.
 */

/** Bytes a value of a field's type takes: a byte, text, a short, a long and a fraction. */
const SIZES = /** @type {Record<number, number>} */ ({ 1: 1, 2: 1, 3: 2, 4: 4, 5: 8 });

/**
 * @typedef {{ data: Uint8Array | Uint8Array[], tags: [tag: number, type: number,
 *     values: number[]][] }} TiffPage  a fraction's two numbers are two values
 * @param {TiffPage[]} pages @param {boolean} [little]
 * @param {(ifds: number[]) => number} [last]  where the last image says the next is
 */
export function tiffFile(pages, little = true, last = ()=>0){
    const file = new Uint8Array(1 << 16);
    const view = new DataView(file.buffer);
    file.set(little ? [0x49, 0x49, 42, 0] : [0x4d, 0x4d, 0, 42]);
    let at = 8;
    let link = 4;
    /** @type {number[]} */
    const ifds = [];
    /** @param {number} to @param {number} type @param {number[]} values */
    const write = (to, type, values)=>values.forEach((value, i)=>{
        const size = type === 5 ? 4 : SIZES[type];
        size === 1 ? view.setUint8(to + i, value)
            : size === 2 ? view.setUint16(to + i * 2, value, little)
                : view.setUint32(to + i * 4, value, little);
    });
    for (const { data, tags } of pages)
    {
        const strips = Array.isArray(data) ? data : [data];
        const offsets = strips.map(strip=>{
            const start = at;
            file.set(strip, start);
            at += strip.length + 1 & ~1;
            return start;
        });
        const all = [...tags, [273, 4, offsets], [279, 4, strips.map(strip=>strip.length)]]
            .sort(([a], [b])=>Number(a) - Number(b));
        view.setUint32(link, at, little);
        ifds.push(at);
        view.setUint16(at, all.length, little);
        const entries = at + 2;
        link = entries + all.length * 12;
        at = link + 4;
        all.forEach(([tag, type, values], i)=>{
            const [entry, kind, list] = [entries + i * 12, Number(type),
                /** @type {number[]} */ (values)];
            const count = list.length / (kind === 5 ? 2 : 1);
            view.setUint16(entry, Number(tag), little);
            view.setUint16(entry + 2, kind, little);
            view.setUint32(entry + 4, count, little);
            const small = count * SIZES[kind] <= 4;
            write(small ? entry + 8 : at, kind, list);
            if (!small)
            {
                view.setUint32(entry + 8, at, little);
                at += count * SIZES[kind] + 1 & ~1;
            }
        });
    }
    view.setUint32(link, last(ifds), little);
    return file.slice(0, at);
}

/**
 * An image's own tags.
 *
 * @param {number} width @param {number} height @param {number} photometric
 * @param {number} samples @param {number} depth @param {TiffPage['tags']} [more]
 * @returns {TiffPage['tags']}
 */
export const tiffTags = (width, height, photometric, samples, depth, more = [])=>[
    [256, 4, [width]], [257, 4, [height]], [258, 3, new Array(samples).fill(depth)],
    [262, 3, [photometric]], [277, 3, [samples]], ...more];
