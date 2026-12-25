/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * S3TC (DXT1 to DXT5, BC1 to BC3) blocks, decoded and encoded.
 *
 * The same block of bits under OpenGL's S3TC extension, Direct3D 9's DXTn
 * surfaces and Direct3D 10's BC1 to BC3: two RGB565 endpoints, 2-bit
 * selectors per texel, and DXT3's explicit or DXT5's interpolated alpha. Every
 * API that decodes a block for a device that cannot sample one, and D3DX's
 * loaders, read and write through here, so a block means one picture wherever
 * it goes. It lives in media because both the drawing layers and win32's D3DX
 * reach media, and neither reaches the other's internals.
 *
 * Colours are worked as the specification states them: an endpoint is a
 * normalised value (a 5-bit field over 31, a 6-bit one over 63), the blended
 * entries are thirds or the half of those values, and the result is the
 * nearest byte. Bit replication of the endpoints and blending their bytes are
 * both within the hardware tolerance but are off that by one in about one
 * byte in ten; computed from the fields, every entry is the exact answer.
 *
 * Texels are RGBA, four bytes each.
 */

/** @typedef {'dxt1' | 'dxt3' | 'dxt5'} S3tcKind */

/**
 * How many bytes an S3TC image of this shape takes: one block per 4x4, with
 * a partial block still a whole block.
 *
 * @param {S3tcKind} kind
 * @param {number} width
 * @param {number} height
 * @returns {number}
 */
export function compressedBytes(kind, width, height){
    const blocks = Math.ceil(width / 4) * Math.ceil(height / 4);
    return blocks * (kind === 'dxt1' ? 8 : 16);
}

/**
 * A block's four RGBA colours into `palette` (sixteen bytes). DXT1 with
 * `c0 <= c1` has three colours and transparent black; DXT3 and DXT5 always
 * interpolate four, whatever the order (`four`).
 *
 * @param {number} c0 @param {number} c1 @param {boolean} four
 * @param {Uint8Array} palette
 */
function colours(c0, c1, four, palette){
    for (let channel = 0; channel < 3; channel++)
    {
        const shift = channel === 0 ? 11 : channel === 1 ? 5 : 0;
        const max = channel === 1 ? 63 : 31;
        const v0 = (c0 >> shift) & max;
        const v1 = (c1 >> shift) & max;
        palette[channel] = Math.round(v0 * 255 / max);
        palette[4 + channel] = Math.round(v1 * 255 / max);
        if (four)
        {
            palette[8 + channel] = Math.round((2 * v0 + v1) * 255 / (3 * max));
            palette[12 + channel] = Math.round((v0 + 2 * v1) * 255 / (3 * max));
        }
        else
        {
            palette[8 + channel] = Math.round((v0 + v1) * 255 / (2 * max));
            palette[12 + channel] = 0;
        }
    }
    palette[3] = palette[7] = palette[11] = 255;
    palette[15] = four ? 255 : 0;
}

/**
 * The eight values an interpolated block's ends stand for (DXT5's alpha, each
 * channel of BC4 and BC5): ends in falling order give six steps between them,
 * otherwise four and then the range's two extremes, `low` and `high`.
 *
 * @param {number} e0 @param {number} e1 @param {number} low @param {number} high
 * @param {number[] | Int16Array | Uint8Array} into  eight entries
 */
export function alphaLevels(e0, e1, low, high, into){
    into[0] = e0;
    into[1] = e1;
    if (e0 > e1)
    {
        for (let k = 1; k < 7; k++)
        {
            into[1 + k] = Math.round(((7 - k) * e0 + k * e1) / 7);
        }
        return;
    }
    for (let k = 1; k < 5; k++)
    {
        into[1 + k] = Math.round(((5 - k) * e0 + k * e1) / 5);
    }
    into[6] = low;
    into[7] = high;
}

/**
 * The sixteen values of an eight-byte interpolated block of unsigned ends.
 *
 * @param {Uint8Array} data @param {number} at
 * @param {number[] | Uint8Array} [into]  sixteen entries
 * @param {number[] | Uint8Array} [levels]  the eight interpolation steps, reused across blocks
 * @returns {number[] | Uint8Array}
 */
export function decodeAlphaBlock(data, at, into = new Array(16), levels = new Array(8)){
    alphaLevels(data[at], data[at + 1], 0, 255, levels);
    // Forty-eight bits of 3-bit indices, low first: two halves of eight each.
    const low = data[at + 2] | data[at + 3] << 8 | data[at + 4] << 16;
    const high = data[at + 5] | data[at + 6] << 8 | data[at + 7] << 16;
    for (let k = 0; k < 16; k++)
    {
        into[k] = levels[(k < 8 ? low >> (k * 3) : high >> ((k - 8) * 3)) & 7];
    }
    return into;
}

/**
 * Sixteen values into such a block: the largest and smallest as its ends,
 * each value the nearest of the eight steps.
 *
 * @param {ArrayLike<number>} values @param {Uint8Array} out @param {number} at
 */
export function encodeAlphaBlock(values, out, at){
    let a0 = 0;
    let a1 = 255;
    for (let k = 0; k < 16; k++)
    {
        a0 = Math.max(a0, values[k]);
        a1 = Math.min(a1, values[k]);
    }
    const levels = [0, 0, 0, 0, 0, 0, 0, 0];
    alphaLevels(a0, a1, 0, 255, levels);
    // One value is its own end: every index stays 0.
    const steps = a0 === a1 ? 1 : 8;
    let low = 0;
    let high = 0;
    for (let k = 0; k < 16; k++)
    {
        let best = 0;
        for (let i = 1; i < steps; i++)
        {
            if (Math.abs(levels[i] - values[k]) < Math.abs(levels[best] - values[k]))
            {
                best = i;
            }
        }
        if (k < 8)
        {
            low |= best << (k * 3);
        }
        else
        {
            high |= best << ((k - 8) * 3);
        }
    }
    out[at] = a0;
    out[at + 1] = a1;
    for (let k = 0; k < 3; k++)
    {
        out[at + 2 + k] = (low >> (k * 8)) & 0xff;
        out[at + 5 + k] = (high >> (k * 8)) & 0xff;
    }
}

/**
 * Decodes an S3TC image into RGBA texels.
 *
 * DXT1's three-colour mode decodes index 3 as transparent black. A caller
 * whose surface has no alpha channel at all (OpenGL's `GL_RGB_S3TC_DXT1`)
 * conforms the result afterward, the way every other format's alpha is
 * conformed on upload - decoding is the same either way.
 *
 * A block's palette and alphas are worked in small arrays made once per
 * call, not per block: a texture of a few hundred texels square is thousands
 * of blocks. `into`, when it is large enough, receives the texels instead of
 * an array made for them - for a caller that hands them on at once and
 * decodes the next level into the same bytes.
 *
 * @param {Uint8Array} bytes
 * @param {S3tcKind} kind
 * @param {number} width
 * @param {number} height
 * @param {Uint8Array} [into]
 * @returns {Uint8Array | null} null when the bytes are too few for the shape
 */
export function decodeS3tc(bytes, kind, width, height, into){
    if (bytes.byteLength < compressedBytes(kind, width, height))
    {
        return null;
    }
    const decoder = createS3tcDecoder(kind, width, height, into);
    decoder.take(bytes, 0);
    return decoder.texels;
}

/**
 * Write complete runs of blocks to their place in one output image. `first`
 * is the first block's ordinal, so a run can start or end inside a block row.
 *
 * @param {S3tcKind} kind @param {number} width @param {number} height
 * @param {Uint8Array} [into] @param {'rgba' | 'bgra'} [order]
 */
export function createS3tcDecoder(kind, width, height, into, order = 'rgba'){
    const dxt1 = kind === 'dxt1';
    const blockBytes = dxt1 ? 8 : 16;
    const length = width * height * 4;
    const texels = into !== undefined && into.length >= length
        ? into.subarray(0, length)
        : new Uint8Array(length);
    const blocksAcross = Math.ceil(width / 4);
    const blocks = blocksAcross * Math.ceil(height / 4);
    const palette = new Uint8Array(16);
    const alpha = new Uint8Array(16);
    const levels = new Uint8Array(8);
    const red = order === 'bgra' ? 2 : 0;
    const blue = 2 - red;
    /** @param {Uint8Array} bytes @param {number} first */
    const take = (bytes, first)=>{
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const end = Math.min(blocks, first + Math.floor(bytes.length / blockBytes));
        let bx = first % blocksAcross;
        let by = Math.floor(first / blocksAcross);
        for (let index = first; index < end; index++)
        {
            const block = (index - first) * blockBytes;
            const colourAt = dxt1 ? block : block + 8;
            const c0 = view.getUint16(colourAt, true);
            const c1 = view.getUint16(colourAt + 2, true);
            const indices = view.getUint32(colourAt + 4, true);
            colours(c0, c1, !dxt1 || c0 > c1, palette);
            if (kind === 'dxt3')
            {
                for (let i = 0; i < 16; i++)
                {
                    alpha[i] = ((bytes[block + (i >> 1)] >> ((i & 1) * 4)) & 0xf) * 17;
                }
            }
            else if (kind === 'dxt5')
            {
                decodeAlphaBlock(bytes, block, alpha, levels);
            }
            for (let i = 0; i < 16; i++)
            {
                const x = bx * 4 + (i & 3);
                const y = by * 4 + (i >> 2);
                if (x >= width || y >= height)
                {
                    continue;
                }
                const colour = ((indices >>> (i * 2)) & 3) * 4;
                const at = (y * width + x) * 4;
                texels[at] = palette[colour + red];
                texels[at + 1] = palette[colour + 1];
                texels[at + 2] = palette[colour + blue];
                texels[at + 3] = dxt1 ? palette[colour + 3] : alpha[i];
            }
            if (++bx === blocksAcross)
            {
                bx = 0;
                by++;
            }
        }
    };
    return { texels, take };
}

/** @param {number} byte @param {number} bits @returns {number} the nearest field of `bits` */
const fieldOfByte = (byte, bits)=>Math.round(byte * ((1 << bits) - 1) / 255);

/** A block's sixteen texels, a channel apart, and what the last `matched` made of it. */
const REDS = new Int32Array(16);
const GREENS = new Int32Array(16);
const BLUES = new Int32Array(16);
const ALPHAS = new Int32Array(16);
const ENTRIES = new Int32Array(12);
const MATCH = { indices: 0, error: 0 };
/** A colour of three bytes as RGB565, each channel to the nearest of its steps.
 * @param {number} r @param {number} g @param {number} b */
const packed = (r, g, b)=>((r * 62 + 255) / 510 | 0) << 11 | ((g * 126 + 255) / 510 | 0) << 5
    | ((b * 62 + 255) / 510 | 0);
/** @param {number} value */
const toByte = value=>Math.max(0, Math.min(255, value));

/**
 * The texels of the block each given the nearest of the colours two ends stand for, as
 * `colours` has them: the indices and the sum of the squared distances into `MATCH`.
 *
 * @param {number} c0 @param {number} c1 @param {boolean} four
 * @param {boolean} punch  a texel under half alpha takes the transparent entry
 */
function matched(c0, c1, four, punch){
    for (let channel = 0; channel < 3; channel++)
    {
        const shift = channel === 0 ? 11 : channel === 1 ? 5 : 0;
        const max = channel === 1 ? 63 : 31;
        const v0 = c0 >> shift & max;
        const v1 = c1 >> shift & max;
        ENTRIES[channel] = (v0 * 510 + max) / (2 * max) | 0;
        ENTRIES[3 + channel] = (v1 * 510 + max) / (2 * max) | 0;
        ENTRIES[6 + channel] = four ? ((2 * v0 + v1) * 510 + 3 * max) / (6 * max) | 0
            : ((v0 + v1) * 255 + max) / (2 * max) | 0;
        ENTRIES[9 + channel] = ((v0 + 2 * v1) * 510 + 3 * max) / (6 * max) | 0;
    }
    const entries = four ? 4 : 3;
    let indices = 0;
    let error = 0;
    for (let k = 0; k < 16; k++)
    {
        if (punch && ALPHAS[k] < 128)
        {
            indices |= 3 << k * 2;
            continue;
        }
        let best = 0;
        let least = 1 << 30;
        for (let entry = 0; entry < entries; entry++)
        {
            const r = ENTRIES[entry * 3] - REDS[k];
            const g = ENTRIES[entry * 3 + 1] - GREENS[k];
            const b = ENTRIES[entry * 3 + 2] - BLUES[k];
            const distance = r * r + g * g + b * b;
            if (distance < least)
            {
                least = distance;
                best = entry;
            }
        }
        indices |= best << k * 2;
        error += least;
    }
    MATCH.indices = indices;
    MATCH.error = error;
}

/**
 * The ends of the block's colours, as two RGB565 in one number: its outermost texels along the
 * axis its colours lie on, found by three steps of the power method on their covariance.
 *
 * @param {boolean} punch  a texel under half alpha has no colour
 */
function endsOf(punch){
    let [n, r, g, b] = [0, 0, 0, 0];
    for (let k = 0; k < 16; k++)
    {
        if (!punch || ALPHAS[k] >= 128)
        {
            n++;
            r += REDS[k];
            g += GREENS[k];
            b += BLUES[k];
        }
    }
    if (n === 0)
    {
        return 0;
    }
    r = r / n | 0;
    g = g / n | 0;
    b = b / n | 0;
    let [rr, gg, bb, rg, rb, gb] = [0, 0, 0, 0, 0, 0];
    for (let k = 0; k < 16; k++)
    {
        if (!punch || ALPHAS[k] >= 128)
        {
            const dr = REDS[k] - r;
            const dg = GREENS[k] - g;
            const db = BLUES[k] - b;
            rr += dr * dr;
            gg += dg * dg;
            bb += db * db;
            rg += dr * dg;
            rb += dr * db;
            gb += dg * db;
        }
    }
    // The covariance's row of the channel that moves most: never across the axis.
    let [vr, vg, vb] = rr >= gg && rr >= bb ? [rr, rg, rb] : gg >= bb ? [rg, gg, gb]
        : [rb, gb, bb];
    for (let step = 0; step < 4; step++)
    {
        // No channel past 255, so the products below stay within 32 bits.
        const scale = (Math.max(Math.abs(vr), Math.abs(vg), Math.abs(vb)) / 256 | 0) + 1;
        vr = vr / scale | 0;
        vg = vg / scale | 0;
        vb = vb / scale | 0;
        if (step === 3)
        {
            break;
        }
        const x = vr * rr + vg * rg + vb * rb;
        const y = vr * rg + vg * gg + vb * gb;
        vb = vr * rb + vg * gb + vb * bb;
        vr = x;
        vg = y;
    }
    let least = 1 << 30;
    let most = -(1 << 30);
    let low = 0;
    let high = 0;
    for (let k = 0; k < 16; k++)
    {
        if (!punch || ALPHAS[k] >= 128)
        {
            const along = REDS[k] * vr + GREENS[k] * vg + BLUES[k] * vb;
            if (along < least)
            {
                least = along;
                low = k;
            }
            if (along > most)
            {
                most = along;
                high = k;
            }
        }
    }
    return packed(REDS[high], GREENS[high], BLUES[high]) << 16
        | packed(REDS[low], GREENS[low], BLUES[low]);
}

/**
 * The ends that fit the block best for the indices it has, by least squares, as two RGB565 in
 * one number; `ends` itself where every texel has one index.
 *
 * @param {number} ends @param {number} indices
 */
function refined(ends, indices){
    let [aa, ab, bb] = [0, 0, 0];
    let [r0, g0, b0, r1, g1, b1] = [0, 0, 0, 0, 0, 0];
    for (let k = 0; k < 16; k++)
    {
        const index = indices >>> k * 2 & 3;
        // How many thirds of the first end the entry is; the rest is of the second.
        const a = index === 0 ? 3 : index === 1 ? 0 : 4 - index;
        const b = 3 - a;
        aa += a * a;
        ab += a * b;
        bb += b * b;
        r0 += a * REDS[k];
        g0 += a * GREENS[k];
        b0 += a * BLUES[k];
        r1 += b * REDS[k];
        g1 += b * GREENS[k];
        b1 += b * BLUES[k];
    }
    const whole = aa * bb - ab * ab;
    if (whole === 0)
    {
        return ends;
    }
    return packed(toByte((r0 * bb - r1 * ab) * 3 / whole | 0),
        toByte((g0 * bb - g1 * ab) * 3 / whole | 0),
        toByte((b0 * bb - b1 * ab) * 3 / whole | 0)) << 16
        | packed(toByte((r1 * aa - r0 * ab) * 3 / whole | 0),
            toByte((g1 * aa - g0 * ab) * 3 / whole | 0),
            toByte((b1 * aa - b0 * ab) * 3 / whole | 0));
}

/** @param {number} ends  two RGB565 @returns {number} the same, the second first */
const swapped = ends=>ends << 16 | ends >>> 16;

/**
 * Encodes RGBA texels into S3TC blocks: a block's colours placed between two ends on the axis
 * they lie on, moved once to fit better, each texel the nearest of the colours the block decodes
 * to. A block that is one colour decodes back to that colour as far as RGB565 holds it; DXT1
 * keeps a texel under half alpha transparent. Whole numbers of 32 bits throughout, as the GPU's
 * encoder has them (`graphics/webgpu/internal/block-encoder.js`), which gives the same blocks.
 *
 * @param {Uint8Array} texels  width x height RGBA
 * @param {S3tcKind} kind
 * @param {number} width
 * @param {number} height
 * @param {Uint8Array} into  compressedBytes(kind, width, height) bytes
 * @param {{ left: number, top: number, right: number, bottom: number }} [blocks]
 *        in blocks, right and bottom exclusive: the only ones written, the rest left as they were
 * @param {'rgba' | 'bgra'} [order]  Colour channels as held by the source.
 */
export function encodeS3tc(texels, kind, width, height, into, blocks, order = 'rgba'){
    const red = order === 'bgra' ? 2 : 0;
    const blue = 2 - red;
    const dxt1 = kind === 'dxt1';
    const blockBytes = dxt1 ? 8 : 16;
    const across = Math.ceil(width / 4);
    const view = new DataView(into.buffer, into.byteOffset, into.byteLength);
    const area = blocks ?? { left: 0, top: 0, right: across, bottom: Math.ceil(height / 4) };
    for (let by = area.top; by < area.bottom; by++)
    {
        for (let bx = area.left; bx < area.right; bx++)
        {
            let punch = false;
            for (let k = 0; k < 16; k++)
            {
                const x = Math.min(width - 1, bx * 4 + (k & 3));
                const y = Math.min(height - 1, by * 4 + (k >> 2));
                const at = (y * width + x) * 4;
                REDS[k] = texels[at + red];
                GREENS[k] = texels[at + 1];
                BLUES[k] = texels[at + blue];
                ALPHAS[k] = texels[at + 3];
                punch ||= dxt1 && ALPHAS[k] < 128;
            }
            let ends = endsOf(punch);
            // Four colours want the first end above the second; three and transparent the other.
            if (punch ? ends >>> 16 > (ends & 0xffff) : ends >>> 16 < (ends & 0xffff))
            {
                ends = swapped(ends);
            }
            const four = !punch && (!dxt1 || ends >>> 16 > (ends & 0xffff));
            matched(ends >>> 16, ends & 0xffff, four, punch);
            let { indices } = MATCH;
            const { error } = MATCH;
            if (four && error > 0)
            {
                let better = refined(ends, indices);
                if (better >>> 16 < (better & 0xffff))
                {
                    better = swapped(better);
                }
                if (better >>> 16 !== (better & 0xffff))
                {
                    matched(better >>> 16, better & 0xffff, true, false);
                    if (MATCH.error < error)
                    {
                        ends = better;
                        ({ indices } = MATCH);
                    }
                }
            }
            const start = (by * across + bx) * blockBytes;
            const colourAt = dxt1 ? start : start + 8;
            view.setUint16(colourAt, ends >>> 16, true);
            view.setUint16(colourAt + 2, ends & 0xffff, true);
            view.setUint32(colourAt + 4, indices >>> 0, true);
            if (kind === 'dxt3')
            {
                into.fill(0, start, start + 8);
                for (let k = 0; k < 16; k++)
                {
                    into[start + (k >> 1)] |= fieldOfByte(ALPHAS[k], 4) << ((k & 1) * 4);
                }
            }
            else if (kind === 'dxt5')
            {
                encodeAlphaBlock(ALPHAS, into, start);
            }
        }
    }
}
