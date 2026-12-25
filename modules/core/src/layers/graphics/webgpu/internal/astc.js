/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * S3TC's blocks as ASTC 4x4 blocks, for a device that samples ASTC and not BC: what a phone's GPU
 * has. Decoded instead, a texel is four bytes on the GPU; as ASTC it is one.
 *
 * A block's colours are two RGB565 ends and the points a third and two thirds of the way between
 * them, picked by two bits a texel. ASTC (Khronos' KHR_texture_compression_astc_ldr, its block
 * layout in section C.2) says the same with one partition and a 4x4 grid of weights in 0..3, which
 * unquantize to 0, 21, 43 and 64 sixty-fourths. DXT1, and a DXT3 or DXT5 block whose texels are all
 * of one alpha, has its ends at 8 bits: a texel decodes within a step or two of S3TC's own.
 *
 * Alpha of its own takes a second plane of weights, and the block has no room for DXT5's eight
 * steps or DXT3's sixteen: they are the four nearest between the least and the greatest used, and
 * the ends are at 48 levels. That is a loss (`roadmap/decisions.md` A362), and no search is made
 * for a smaller one: each block is rewritten from its own bits.
 *
 * DXT1's block of three stops has a fourth index, black, transparent or opaque by the format: no
 * point of the line. A texture with such a texel is not to be written so (`hasFourthColour`).
 */

/** The format they are written in. */
export const ASTC_BLOCKS = 'astc-4x4-unorm';

/** The bytes of a block, by its kind. @type {Readonly<Record<BlockKind, number>>} */
export const BLOCK_BYTES = Object.freeze({ dxt1: 8, dxt3: 16, dxt5: 16 });
/** @typedef {'dxt1' | 'dxt3' | 'dxt5'} BlockKind */

/** @param {number} value @returns {number} a 5-bit field as a byte */
const from5 = value=>(value << 3) | (value >> 2);
/** @param {number} value @returns {number} a 6-bit field as a byte */
const from6 = value=>(value << 2) | (value >> 4);

/**
 * The block mode field (C.2.10, the first row of table C.2.8): a 4x4 weight
 * grid (B 0, A 2), one plane, low precision, and R the weight range --
 * 0b100 for 0..3, 0b011 for 0..2. Bits 1 and 0 are R2 and R1, bit 4 is R0.
 *
 * @param {number} range  R
 * @returns {number}
 */
const blockMode = range=>(2 << 5) | ((range & 1) << 4) | ((range >> 2) << 1) | ((range >> 1) & 1);

/**
 * Each five trits' packed byte (C.2.12): the least byte the decoding takes
 * to them, indexed by t0 + 3 t1 + 9 t2 + 27 t3 + 81 t4. The least, so that a
 * group cut short by the stream's end -- the weights' last group here holds
 * one trit in two bits -- reads the trits after it as zero.
 */
const TRIT_BYTES = (()=>{
    const bytes = new Uint8Array(243).fill(0xff);
    for (let packed = 255; packed >= 0; packed--)
    {
        const bit = (/** @type {number} */ at, /** @type {number} */ count = 1)=>
            (packed >> at) & ((1 << count) - 1);
        let c;
        let t3;
        let t4;
        if (bit(2, 3) === 0b111)
        {
            c = (bit(5, 3) << 2) | bit(0, 2);
            t4 = 2;
            t3 = 2;
        }
        else
        {
            c = bit(0, 5);
            if (bit(5, 2) === 0b11)
            {
                t4 = 2;
                t3 = bit(7);
            }
            else
            {
                t4 = bit(7);
                t3 = bit(5, 2);
            }
        }
        let t0;
        let t1;
        let t2;
        if ((c & 3) === 3)
        {
            t2 = 2;
            t1 = c >> 4;
            t0 = (((c >> 3) & 1) << 1) | (((c >> 2) & 1) & ~(c >> 3) & 1);
        }
        else if (((c >> 2) & 3) === 3)
        {
            t2 = 2;
            t1 = 2;
            t0 = c & 3;
        }
        else
        {
            t2 = c >> 4;
            t1 = (c >> 2) & 3;
            t0 = (((c >> 1) & 1) << 1) | ((c & 1) & ~(c >> 1) & 1);
        }
        bytes[t0 + 3 * t1 + 9 * t2 + 27 * t3 + 81 * t4] = packed;
    }
    return bytes;
})();

/** @param {number} word @returns {number} its 32 bits in reverse order */
const reversed = word=>{
    let bits = word >>> 0;
    bits = ((bits >>> 1) & 0x55555555) | ((bits & 0x55555555) << 1);
    bits = ((bits >>> 2) & 0x33333333) | ((bits & 0x33333333) << 2);
    bits = ((bits >>> 4) & 0x0f0f0f0f) | ((bits & 0x0f0f0f0f) << 4);
    bits = ((bits >>> 8) & 0x00ff00ff) | ((bits & 0x00ff00ff) << 8);
    return ((bits >>> 16) | (bits << 16)) >>> 0;
};

/**
 * Whether any of these DXT1 blocks has a texel of its fourth colour, which only a block of
 * three stops has: black, transparent or opaque by the format, and with no place in ASTC's.
 *
 * @param {Uint8Array} bytes  whole blocks
 */
export function hasFourthColour(bytes){
    for (let at = 0; at + 8 <= bytes.length; at += 8)
    {
        if ((bytes[at] | bytes[at + 1] << 8) > (bytes[at + 2] | bytes[at + 3] << 8))
        {
            continue;
        }
        const indices = bytes[at + 4] | bytes[at + 5] << 8 | bytes[at + 6] << 16
            | bytes[at + 7] << 24;
        // A texel's two bits both set: index 3.
        if ((indices & (indices >>> 1) & 0x55555555) !== 0)
        {
            return true;
        }
    }
    return false;
}

/** One partition (bits 12:11 zero) and the endpoint mode in bits 16:13: 8, RGB, or 12, RGBA. */
const RGB = 8 << 13;
const RGBA = 12 << 13;
/** Bit 10: two planes, whose second is the alpha's by the two bits under the weights. */
const TWO_PLANES = 1 << 10;

/** An end at 48 levels, a trit over four bits, as the eight bits it stands for (C.2.13). */
const levelOf = (/** @type {number} */ code)=>{
    const flip = (code & 1) * 0x1ff;
    const high = (code & 15) >> 1;
    return (flip & 0x80) | (((code >> 4) * 22 + (high << 6 | high)) ^ flip) >> 2;
};
/** What each code of them stands for. */
const LEVELS = Uint8Array.from({ length: 48 }, (_, code)=>levelOf(code));
/**
 * The code nearest to each of 8 bits. Many of S3TC's few ends lie midway between two levels: the
 * first end of a pair takes the upper and the second the lower, or the picture is paler all over.
 *
 * @param {number} way  1 for the upper, -1 for the lower
 */
const nearest = way=>Uint8Array.from({ length: 256 }, (_, value)=>{
    let best = 0;
    LEVELS.forEach((level, code)=>{
        const nearer = Math.abs(LEVELS[best] - value) - Math.abs(level - value);
        best = nearer > 0 || nearer === 0 && (level - LEVELS[best]) * way > 0 ? code : best;
    });
    return best;
});
const NEAREST = [nearest(1), nearest(-1)];

/** A weight's two bits as they lie in the block, whose stream of weights runs down from its end. */
const TURNED = Uint8Array.of(0, 2, 1, 3);
/** The weight of 0..3 of each colour index: the ends, a third, two thirds. */
const WEIGHT = Uint8Array.of(0, 3, 1, 2);

/** The block being written, and a word for what runs past it. */
const words = new Uint32Array(5);
/** @param {number} at  a bit @param {number} value @param {number} count  its bits */
const put = (at, value, count)=>{
    const shift = at & 31;
    words[at >>> 5] |= value << shift;
    if (shift + count > 32)
    {
        words[(at >>> 5) + 1] |= value >>> (32 - shift);
    }
};

/** The two ends by turns, red, green, blue and alpha. */
const ends = new Uint8Array(8);
/** What each alpha index of the block stands for, which the texels use, and each texel's. */
const alphas = new Uint8Array(16);
const alphaWeights = new Uint8Array(16);
const alphaOf = new Uint8Array(16);

/** The colour ends of a block. @param {number} pair  both RGB565, the first low */
const colourEnds = pair=>{
    ends[0] = from5(pair >>> 11 & 31);
    ends[2] = from6(pair >>> 5 & 63);
    ends[4] = from5(pair & 31);
    ends[1] = from5(pair >>> 27);
    ends[3] = from6(pair >>> 21 & 63);
    ends[5] = from5(pair >>> 16 & 31);
};

/**
 * The colour ends by turns the other way, where the second sums less than the first: an endpoint
 * mode reads such a pair as blue-contracted. Answers what turns the weights with them.
 *
 * @param {boolean} coded  `ends` are codes of 48 levels
 */
const ordered = coded=>{
    const first = coded ? LEVELS[ends[0]] + LEVELS[ends[2]] + LEVELS[ends[4]]
        : ends[0] + ends[2] + ends[4];
    const second = coded ? LEVELS[ends[1]] + LEVELS[ends[3]] + LEVELS[ends[5]]
        : ends[1] + ends[3] + ends[5];
    if (second >= first)
    {
        return 0;
    }
    for (let k = 0; k < 6; k += 2)
    {
        const end = ends[k];
        ends[k] = ends[k + 1];
        ends[k + 1] = end;
    }
    return 3;
};

/** One plane of four weights, its ends whole bytes. @param {number} mode @param {number} indices */
const onePlane = (mode, indices)=>{
    const count = mode === RGB ? 6 : 8;
    const turn = ordered(false);
    words[0] = blockMode(0b100) | mode;
    for (let k = 0; k < count; k++)
    {
        put(17 + k * 8, ends[k], 8);
    }
    let weights = 0;
    for (let texel = 0; texel < 16; texel++)
    {
        weights |= TURNED[WEIGHT[indices >>> texel * 2 & 3] ^ turn] << 30 - texel * 2;
    }
    words[3] |= weights;
};

/** DXT1's block of three stops: weights in 0..2, five trits a byte, the last cut to two bits.
 * @param {number} indices */
const threeStops = indices=>{
    const turned = ordered(false) !== 0;
    words[0] = blockMode(0b011) | RGB;
    for (let k = 0; k < 6; k++)
    {
        put(17 + k * 8, ends[k], 8);
    }
    let weights = 0;
    let group = 0;
    let scale = 1;
    for (let texel = 0; texel < 16; texel++)
    {
        const index = indices >>> texel * 2 & 3;
        const weight = index === 1 ? 2 : index === 2 ? 1 : 0;
        group += (turned ? 2 - weight : weight) * scale;
        scale *= 3;
        if (texel % 5 === 4 || texel === 15)
        {
            weights |= TRIT_BYTES[group] << 8 * Math.floor(texel / 5);
            group = 0;
            scale = 1;
        }
    }
    words[3] |= reversed(weights);
};

/** Colour and alpha a plane each of four weights, the ends at 48 levels. @param {number} indices */
const twoPlanes = indices=>{
    for (let k = 0; k < 8; k++)
    {
        ends[k] = NEAREST[k & 1][ends[k]];
    }
    const turn = ordered(true);
    words[0] = blockMode(0b100) | TWO_PLANES | RGBA;
    // Eight ends as five and three: each its four bits, and between them a byte of their trits.
    for (let k = 0; k < 8; k += 5)
    {
        const base = 17 + k / 5 * 28;
        const past = k === 0;
        const trits = TRIT_BYTES[(ends[k] >> 4) + 3 * (ends[k + 1] >> 4) + 9 * (ends[k + 2] >> 4)
            + (past ? 27 * (ends[3] >> 4) + 81 * (ends[4] >> 4) : 0)];
        put(base, ends[k] & 15 | (trits & 3) << 4 | (ends[k + 1] & 15) << 6
            | (trits >> 2 & 3) << 10 | (ends[k + 2] & 15) << 12 | (trits >> 4 & 1) << 16, 17);
        if (past)
        {
            put(base + 17, ends[3] & 15 | (trits >> 5 & 3) << 4 | (ends[4] & 15) << 6
                | trits >> 7 << 10, 11);
        }
    }
    words[1] |= 3 << 30;
    for (let texel = 0; texel < 16; texel++)
    {
        const both = TURNED[WEIGHT[indices >>> texel * 2 & 3] ^ turn] << 2
            | TURNED[alphaWeights[alphaOf[texel]]];
        words[texel < 8 ? 3 : 2] |= both << 28 - (texel & 7) * 4;
    }
};

/**
 * What a DXT3 or DXT5 block says of alpha, read into `alphaOf`, `ends` and `alphaWeights`: whether
 * its texels are of more than one.
 *
 * @param {BlockKind} kind @param {number} low @param {number} high  its first eight bytes
 */
const alphaEnds = (kind, low, high)=>{
    let used = 0;
    if (kind === 'dxt3')
    {
        for (let texel = 0; texel < 16; texel++)
        {
            const index = (texel < 8 ? low : high) >>> (texel & 7) * 4 & 15;
            alphaOf[texel] = index;
            alphas[index] = index * 17;
            used |= 1 << index;
        }
    }
    else
    {
        const first = low & 255;
        const second = low >>> 8 & 255;
        const steps = first > second ? 7 : 5;
        alphas[0] = first;
        alphas[1] = second;
        alphas[6] = 0;
        alphas[7] = 255;
        for (let k = 1; k < steps; k++)
        {
            alphas[k + 1] = Math.floor((((steps - k) * first + k * second) * 2 + steps)
                / (2 * steps));
        }
        const upper = low >>> 16 | (high & 255) << 16;
        const lower = high >>> 8;
        for (let texel = 0; texel < 16; texel++)
        {
            const index = (texel < 8 ? upper : lower) >>> (texel & 7) * 3 & 7;
            alphaOf[texel] = index;
            used |= 1 << index;
        }
    }
    let least = 255;
    let most = 0;
    for (let index = 0; index < 16; index++)
    {
        if ((used >> index & 1) !== 0)
        {
            least = Math.min(least, alphas[index]);
            most = Math.max(most, alphas[index]);
        }
    }
    ends[6] = least;
    ends[7] = most;
    const range = most - least;
    if (range === 0)
    {
        return false;
    }
    for (let index = 0; index < 16; index++)
    {
        if ((used >> index & 1) !== 0)
        {
            // Midway between two weights, an even index takes the upper and an odd the lower.
            alphaWeights[index] = Math.floor(((alphas[index] - least) * 6 + range - (index & 1))
                / (2 * range));
        }
    }
    return true;
};

/** @param {Uint8Array} bytes @param {number} at */
const wordAt = (bytes, at)=>bytes[at] | bytes[at + 1] << 8 | bytes[at + 2] << 16
    | bytes[at + 3] << 24;

/**
 * `count` blocks of S3TC from byte `at` of `from`, each as an ASTC block, the first from word `to`
 * of `into`. Makes nothing.
 *
 * @param {BlockKind} kind @param {Uint8Array} from @param {number} at
 * @param {Uint32Array} into @param {number} to @param {number} count
 */
export function blocksToAstc(kind, from, at, into, to, count){
    const bytes = BLOCK_BYTES[kind];
    for (let block = 0; block < count; block++, at += bytes, to += 4)
    {
        words.fill(0);
        const colour = at + bytes - 8;
        const pair = wordAt(from, colour);
        const indices = wordAt(from, colour + 4);
        const alpha = kind !== 'dxt1' && alphaEnds(kind, wordAt(from, at), wordAt(from, at + 4));
        colourEnds(pair);
        if (alpha)
        {
            twoPlanes(indices);
        }
        // Only DXT1 has a block of three stops: the others' colours are four whatever their order.
        else if (kind === 'dxt1' && (pair & 0xffff) <= pair >>> 16)
        {
            threeStops(indices);
        }
        else
        {
            onePlane(kind === 'dxt1' ? RGB : RGBA, indices);
        }
        into[to] = words[0];
        into[to + 1] = words[1];
        into[to + 2] = words[2];
        into[to + 3] = words[3];
    }
}
