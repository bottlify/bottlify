/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * ASTC 4x4 blocks decoded as Khronos' specification says (KHR_texture_compression_astc_ldr, C.2),
 * for what `astc.js` writes and no more: one partition, a 4x4 grid of weights in 0..3 or 0..2, one
 * plane or two, ends of RGB or RGBA. Anything else throws, so a block of another shape cannot pass
 * by being misread. It shares nothing with the writer. The same reading of 131,072 blocks agreed
 * with Chromium's own (ANGLE on SwiftShader) within one step of 255, 2026-12-25.
 */

/** Five trits of a packed byte (C.2.12). @param {number} packed */
function tritsOf(packed){
    const bits = (/** @type {number} */ of, /** @type {number} */ high, low = high)=>
        (of >> low) & ((1 << (high - low + 1)) - 1);
    let c = bits(packed, 4, 0);
    let t3 = bits(packed, 6, 5);
    let t4 = bits(packed, 7);
    if (bits(packed, 4, 2) === 7)
    {
        c = bits(packed, 7, 5) << 2 | bits(packed, 1, 0);
        t3 = t4 = 2;
    }
    else if (t3 === 3)
    {
        t3 = t4;
        t4 = 2;
    }
    if (bits(c, 1, 0) === 3)
    {
        return [bits(c, 3) << 1 | bits(c, 2) & ~bits(c, 3) & 1, bits(c, 4), 2, t3, t4];
    }
    if (bits(c, 3, 2) === 3)
    {
        return [bits(c, 1, 0), 2, 2, t3, t4];
    }
    return [bits(c, 1) << 1 | bits(c, 0) & ~bits(c, 1) & 1, bits(c, 3, 2), bits(c, 4), t3, t4];
}

/**
 * `count` numbers of a trit and `plain` bits each, from a stream that ends at its length.
 *
 * @param {(at: number) => number} bitOf @param {number} count @param {number} plain
 * @returns {{ trit: number, bits: number }[]}
 */
function tritNumbers(bitOf, count, plain){
    const total = count * plain + Math.ceil(count * 8 / 5);
    let at = 0;
    const take = (/** @type {number} */ wanted)=>{
        let value = 0;
        for (let k = 0; k < wanted; k++, at++)
        {
            value |= (at < total ? bitOf(at) : 0) << k;
        }
        return value;
    };
    /** @type {{ trit: number, bits: number }[]} */
    const numbers = [];
    while (numbers.length < count)
    {
        let packed = 0;
        let shift = 0;
        const bits = [2, 2, 1, 2, 1].map(share=>{
            const own = take(plain);
            packed |= take(share) << shift;
            shift += share;
            return own;
        });
        const trits = tritsOf(packed);
        bits.forEach((own, k)=>{
            numbers.length < count && numbers.push({ trit: trits[k], bits: own });
        });
    }
    return numbers;
}

/** An end of 48 levels (C.2.13). @param {{ trit: number, bits: number }} number */
const endOf48 = ({ trit, bits })=>{
    const [a, b, c, d] = [0, 1, 2, 3].map(k=>bits >> k & 1);
    const flip = a ? 0x1ff : 0;
    const pattern = parseInt(`${d}${c}${b}000${d}${c}${b}`, 2);
    return flip & 0x80 | ((trit * 22 + pattern) ^ flip) >> 2;
};

/** @param {Uint8Array} block  sixteen bytes @returns {Uint8Array}  sixteen texels of RGBA */
export function decodeAstcBlock(block){
    const bit = (/** @type {number} */ at)=>block[at >> 3] >> (at & 7) & 1;
    const bits = (/** @type {number} */ at, /** @type {number} */ count)=>{
        let value = 0;
        for (let k = 0; k < count; k++)
        {
            value |= bit(at + k) << k;
        }
        return value;
    };
    const range = bits(4, 1) | bits(0, 1) << 1 | bits(1, 1) << 2;
    if (bits(2, 2) !== 0 || bits(5, 2) !== 2 || bits(7, 2) !== 0 || bits(9, 1) !== 0
        || bits(11, 2) !== 0 || (range !== 4 && range !== 3))
    {
        throw new Error(`no 4x4 grid of weights in 0..3 or 0..2, one partition: ${bits(0, 17)}`);
    }
    const planes = bits(10, 1) + 1;
    const mode = bits(13, 4);
    if ((mode !== 8 && mode !== 12) || planes === 2 && (mode !== 12 || range !== 4
        || bits(62, 2) !== 3))
    {
        throw new Error(`endpoint mode ${mode} with ${planes} planes`);
    }
    const fromEnd = (/** @type {number} */ at)=>bit(127 - at);
    const weights = range === 4 ? Array.from({ length: 16 * planes }, (_, k)=>
        [0, 21, 43, 64][fromEnd(k * 2) | fromEnd(k * 2 + 1) << 1])
        : tritNumbers(fromEnd, 16, 0).map(({ trit })=>[0, 32, 64][trit]);
    const ends = planes === 2 ? tritNumbers(at=>bit(17 + at), 8, 4).map(endOf48)
        : Array.from({ length: mode === 8 ? 6 : 8 }, (_, k)=>bits(17 + k * 8, 8));
    if (ends[1] + ends[3] + ends[5] < ends[0] + ends[2] + ends[4])
    {
        throw new Error('ends the other way round, read as blue-contracted');
    }
    const texels = new Uint8Array(64);
    for (let at = 0; at < 64; at++)
    {
        const channel = at & 3;
        const weight = weights[(at >> 2) * planes + (planes === 2 && channel === 3 ? 1 : 0)];
        const from = (ends[channel * 2] ?? 255) * 257;
        const to = (ends[channel * 2 + 1] ?? 255) * 257;
        texels[at] = (from * (64 - weight) + to * weight + 32) >> 14;
    }
    return texels;
}

/**
 * An image of such blocks as RGBA, what lies past its edges left out.
 *
 * @param {Uint8Array} blocks @param {number} width @param {number} height
 */
export function decodeAstc(blocks, width, height){
    const across = Math.ceil(width / 4);
    const out = new Uint8Array(width * height * 4);
    for (let block = 0; block < across * Math.ceil(height / 4); block++)
    {
        const texels = decodeAstcBlock(blocks.subarray(block * 16, block * 16 + 16));
        for (let texel = 0; texel < 16; texel++)
        {
            const x = block % across * 4 + (texel & 3);
            const y = Math.floor(block / across) * 4 + (texel >> 2);
            if (x < width && y < height)
            {
                out.set(texels.subarray(texel * 4, texel * 4 + 4), (y * width + x) * 4);
            }
        }
    }
    return out;
}
