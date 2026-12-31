/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An MPEG audio layer III decoder, from ISO/IEC 11172-3 (MPEG-1) and 13818-3
 * (MPEG-2's lower sampling frequencies, and MPEG-2.5 by the same rules).
 *
 * It decodes one whole frame from bytes where they lie into 16-bit samples
 * where they go, both views of the guest's memory, and keeps what a stream
 * carries from frame to frame - the bit reservoir, the IMDCT overlap, the
 * synthesis buffer - in a region of `LAYER3_STATE_BYTES` the caller gives it,
 * also in the guest's memory. Nothing of the stream is held anywhere else.
 */

import { once } from '../../../system/once.js';
import {
    HUFFMAN_CODES, TABLE_CODES, TABLE_LINBITS, COUNT1_A, COUNT1_B, BANDS_LONG, BANDS_SHORT,
    PRETAB, SLEN, LSF_SCALEFACTORS, ALIAS, WINDOW,
} from './layer3-tables.js';

// The state region: words, then floats, then the reservoir's bytes.
const HEAD = 0;
const HEAD_WORDS = 8;
const RAW = HEAD + HEAD_WORDS * 4;
const SCALE = RAW + 576 * 4;
const SCALE_WORDS = 2 * 40;
const LIMIT = SCALE + SCALE_WORDS * 4;
const OVERLAP = LIMIT + 40 * 4;
const SYNTH = OVERLAP + 2 * 576 * 4;
const LINES = SYNTH + 2 * 1024 * 4;
const RESERVOIR = LINES + 2 * 576 * 4;
/** The most main data one frame carries (a 1441-byte frame less its header), plus 511 held back. */
const RESERVOIR_BYTES = 2048;
/** 11172-3 2.4.1.7: main_data_begin reaches back at most 511 bytes. */
const RESERVOIR_REACH = 511;

/** Bytes a stream's decoder state takes: a multiple of 4, laid out on a 4-aligned address. */
export const LAYER3_STATE_BYTES = RESERVOIR + RESERVOIR_BYTES;

// Words of the head.
const HELD = 0;
const SYNTH_AT = 1;

/**
 * A prefix code as a tree: node n's children at 2n and 2n + 1, an inner node
 * by its index, a leaf as -(symbol + 1), a code the table lacks as 0.
 *
 * @param {number[]} codes  `hcod << 5 | hlen` by symbol
 */
function codeTree(codes){
    const tree = [0, 0];
    codes.forEach((entry, symbol)=>{
        const length = entry & 31;
        const code = entry >>> 5;
        let node = 0;
        for (let bit = length - 1; bit >= 0; bit--)
        {
            const slot = node * 2 + ((code >>> bit) & 1);
            if (bit === 0)
            {
                tree[slot] = -(symbol + 1);
            }
            else
            {
                if (tree[slot] === 0)
                {
                    tree[slot] = tree.length / 2;
                    tree.push(0, 0);
                }
                node = tree[slot];
            }
        }
    });
    return Int32Array.from(tree);
}

/** Each table's x and y run 0..size-1: the side of its square. */
const TABLE_SIZE = { 1: 2, 2: 3, 3: 3, 5: 4, 6: 4, 7: 6, 8: 6, 9: 6, 10: 8, 11: 8, 12: 8,
    13: 16, 15: 16, 16: 16, 24: 16 };

/** |i|^(4/3) for every value the largest table and linbits can code. */
// cold: a table, made once
const powers = ()=>Float64Array.from({ length: 8207 }, (_, i)=>i ** (4 / 3));

/** 2.4.3.4.10.2: the IMDCT's cosines, 36-point and 12-point. */
const cosines = (/** @type {number} */ points)=>{
    const lines = points / 2;
    // cold: a table, made once
    return Float64Array.from({ length: points * lines }, (_, at)=>Math.cos(Math.PI / (2 * points)
        * (2 * Math.floor(at / lines) + 1 + lines) * (2 * (at % lines) + 1)));
};

/** 2.4.3.4.10.3: the windows by block type (2's is one short window, 12 long). */
const windowOf = (/** @type {number} */ type)=>{
    const window = new Float64Array(36);
    for (let i = 0; i < 36; i++)
    {
        const long = Math.sin(Math.PI / 36 * (i + 0.5));
        if (type === 0)
        {
            window[i] = long;
        }
        else if (type === 1)
        {
            window[i] = i < 18 ? long : i < 24 ? 1
                : i < 30 ? Math.sin(Math.PI / 12 * (i - 18 + 0.5)) : 0;
        }
        else if (type === 3)
        {
            window[i] = i < 6 ? 0 : i < 12 ? Math.sin(Math.PI / 12 * (i - 6 + 0.5)) : i < 18 ? 1
                : long;
        }
        else
        {
            window[i] = i < 12 ? Math.sin(Math.PI / 12 * (i + 0.5)) : 0;
        }
    }
    return window;
};

/** Annex A, Figure A.2: the window D from its half, mirrored. */
function synthesisWindow(){
    const whole = new Float64Array(512);
    for (let i = 0; i <= 256; i++)
    {
        whole[i] = WINDOW[i] / 65536;
        if (i > 0)
        {
            whole[512 - i] = (i & 63) === 0 ? whole[i] : -whole[i];
        }
    }
    return whole;
}

/**
 * The scalefactor bands of one granule in the order its lines are coded:
 * `[width, first frequency line, window (-1 for long), scalefactor index (-1
 * for a band that has none), band]` five at a time. A short band is coded a
 * window at a time; a mixed block's long part covers the two lowest subbands
 * and its short part starts at short band 3.
 *
 * @param {number} rate @param {'long' | 'short' | 'mixed'} kind
 */
function bandPlan(rate, kind){
    const long = BANDS_LONG[rate];
    const short = BANDS_SHORT[rate];
    /** @type {number[]} */
    const plan = [];
    let longBands = 0;
    if (kind !== 'short')
    {
        // A mixed block's long bands end where its short band 3 begins: eight
        // of them in MPEG-1, six at the lower rates.
        longBands = kind === 'long' ? 22 : long.indexOf(3 * short[3]);
        for (let band = 0; band < longBands; band++)
        {
            plan.push(long[band + 1] - long[band], long[band], -1, band < 21 ? band : -1, band);
        }
    }
    if (kind !== 'long')
    {
        const first = kind === 'mixed' ? 3 : 0;
        for (let band = first; band < 13; band++)
        {
            for (let window = 0; window < 3; window++)
            {
                plan.push(short[band + 1] - short[band], short[band], window,
                    band < 12 ? longBands + (band - first) * 3 + window : -1, band);
            }
        }
    }
    return Int32Array.from(plan);
}

/** What decoding reads, made with the first frame: few programs play one. */
const decoding = once(()=>({
    /** Each table's codes as a tree, by its number. @type {Record<string, Int32Array>} */
    trees: Object.fromEntries(Object.entries(HUFFMAN_CODES).map(([table, codes])=>
        [table, codeTree(codes)])),
    count1Trees: [codeTree(COUNT1_A), codeTree(COUNT1_B)],
    pow43: powers(),
    cos36: cosines(36),
    cos12: cosines(12),
    windows: [0, 1, 2, 3].map(windowOf),
    // 2.4.3.4.9: alias reduction's butterflies.
    aliasCs: ALIAS.map(c=>1 / Math.sqrt(1 + c * c)),
    aliasCa: ALIAS.map(c=>c / Math.sqrt(1 + c * c)),
    // Annex A, Figure A.2: the synthesis matrixing N[i][k].
    matrix: Float64Array.from({ length: 64 * 32 }, (_, at)=>
        Math.cos((16 + (at >> 5)) * (2 * (at & 31) + 1) * Math.PI / 64)),
    synthesis: synthesisWindow(),
    plans: BANDS_LONG.map((_, rate)=>({ long: bandPlan(rate, 'long'),
        short: bandPlan(rate, 'short'), mixed: bandPlan(rate, 'mixed') })),
}));

// The bit reader: one stream of bits at a time, as decoding is one frame at a time.
const EMPTY_BITS = new Uint8Array(0);
/** @type {Uint8Array} */
let bits = EMPTY_BITS;
let at = 0;
/** @param {number} count */
const read = count=>{
    let value = 0;
    for (let i = 0; i < count; i++)
    {
        value = (value << 1) | ((bits[at >>> 3] >>> (7 - (at & 7))) & 1);
        at++;
    }
    return value;
};
/** @param {Int32Array} tree */
const readCode = tree=>{
    let node = 0;
    for (;;)
    {
        const next = tree[node * 2 + read(1)];
        if (next <= 0)
        {
            return next < 0 ? -next - 1 : 0;
        }
        node = next;
    }
};

/**
 * @typedef {Object} Granule
 * @property {number} part23  bits of scalefactors and Huffman code
 * @property {number} bigValues
 * @property {number} globalGain
 * @property {number} compress   scalefac_compress
 * @property {number} blockType
 * @property {boolean} mixed
 * @property {number[]} tables
 * @property {number[]} subblockGain
 * @property {number} region1   first line of region 1, in coded order
 * @property {number} region2
 * @property {number} preflag
 * @property {number} scaleShift  1 when scalefac_scale is set, else 0
 * @property {number} count1Table
 * @property {Int32Array} plan
 */

/**
 * The side information, 2.4.1.7 (and 13818-3 2.4.1.7): read from `bits` at `at`.
 *
 * @param {boolean} lsf @param {number} channels @param {number} rate
 */
function readSideInfo(lsf, channels, rate){
    const plans = decoding().plans[rate];
    const mainBegin = read(lsf ? 8 : 9);
    read(lsf ? channels : channels === 1 ? 5 : 3);
    /** @type {number[][]} */
    const scfsi = [];
    for (let ch = 0; ch < channels; ch++)
    {
        scfsi.push(lsf ? [0, 0, 0, 0] : [read(1), read(1), read(1), read(1)]);
    }
    /** @type {Granule[][]} */
    const granules = [];
    for (let gr = 0; gr < (lsf ? 1 : 2); gr++)
    {
        /** @type {Granule[]} */
        const row = [];
        for (let ch = 0; ch < channels; ch++)
        {
            const part23 = read(12);
            const bigValues = read(9);
            const globalGain = read(8);
            const compress = read(lsf ? 9 : 4);
            const switched = read(1) === 1;
            let blockType = 0;
            let mixed = false;
            const tables = [0, 0, 0];
            const subblockGain = [0, 0, 0];
            let region1 = 0;
            let region2 = 576;
            /** @type {Int32Array} */
            let plan;
            if (switched)
            {
                blockType = read(2);
                mixed = read(1) === 1;
                tables[0] = read(5);
                tables[1] = read(5);
                subblockGain[0] = read(3);
                subblockGain[1] = read(3);
                subblockGain[2] = read(3);
                plan = blockType !== 2 ? plans.long : mixed ? plans.mixed
                    : plans.short;
                // 2.4.2.7 region0_count's defaults, 8 for a short block and 7
                // otherwise, count the plan's entries - a short band once per
                // window; region 1 runs to the end.
                const count = blockType === 2 && !mixed ? 8 : 7;
                for (let entry = 0; entry <= count; entry++)
                {
                    region1 += plan[entry * 5];
                }
            }
            else
            {
                tables[0] = read(5);
                tables[1] = read(5);
                tables[2] = read(5);
                const count0 = read(4);
                const count1 = read(3);
                plan = plans.long;
                region1 = BANDS_LONG[rate][Math.min(22, count0 + 1)];
                region2 = BANDS_LONG[rate][Math.min(22, count0 + count1 + 2)];
            }
            const preflag = lsf ? 0 : read(1);
            const scaleShift = read(1);
            const count1Table = read(1);
            row.push({ part23, bigValues, globalGain, compress, blockType, mixed, tables,
                subblockGain, region1, region2, preflag, scaleShift, count1Table, plan });
        }
        granules.push(row);
    }
    return { mainBegin, scfsi, granules };
}

/**
 * MPEG-1 scalefactors, 2.4.2.7: into `scale` by plan index; a granule 1 band
 * group with scfsi set keeps granule 0's.
 *
 * @param {Granule} g @param {Int32Array} scale @param {number} base
 * @param {number[]} scfsi @param {number} gr
 */
function readScalefactors(g, scale, base, scfsi, gr){
    const slen1 = SLEN[0][g.compress];
    const slen2 = SLEN[1][g.compress];
    if (g.blockType === 2)
    {
        const longBands = g.mixed ? 8 : 0;
        for (let i = 0; i < longBands; i++)
        {
            scale[base + i] = read(slen1);
        }
        for (let band = g.mixed ? 3 : 0; band < 12; band++)
        {
            for (let window = 0; window < 3; window++)
            {
                scale[base + longBands + (band - (g.mixed ? 3 : 0)) * 3 + window] =
                    read(band < 6 ? slen1 : slen2);
            }
        }
        return;
    }
    const groups = [0, 6, 11, 16, 21];
    for (let group = 0; group < 4; group++)
    {
        if (gr === 1 && scfsi[group])
        {
            continue;
        }
        for (let band = groups[group]; band < groups[group + 1]; band++)
        {
            scale[base + band] = read(group < 2 ? slen1 : slen2);
        }
    }
}

/**
 * MPEG-2 scalefactors, 13818-3 2.4.3.2: four groups of `slen` bits, read in
 * plan order; `limit` keeps each one's largest value, the illegal intensity
 * position. A group read with no bits has none: its bands sit at position 0,
 * the centre. Returns the intensity scale for the right channel of intensity stereo.
 *
 * @param {Granule} g @param {Int32Array} scale @param {number} base
 * @param {Int32Array} limit @param {boolean} intensityRight
 */
function readLsfScalefactors(g, scale, base, limit, intensityRight){
    const slen = [0, 0, 0, 0];
    let row = 0;
    let sfc = g.compress;
    if (intensityRight)
    {
        sfc >>>= 1;
        if (sfc < 180)
        {
            slen[0] = Math.floor(sfc / 36);
            slen[1] = Math.floor((sfc % 36) / 6);
            slen[2] = sfc % 36 % 6;
            row = 3;
        }
        else if (sfc < 244)
        {
            sfc -= 180;
            slen[0] = (sfc & 63) >>> 4;
            slen[1] = (sfc & 15) >>> 2;
            slen[2] = sfc & 3;
            row = 4;
        }
        else
        {
            sfc -= 244;
            slen[0] = Math.floor(sfc / 3);
            slen[1] = sfc % 3;
            row = 5;
        }
    }
    else if (sfc < 400)
    {
        slen[0] = Math.floor((sfc >>> 4) / 5);
        slen[1] = (sfc >>> 4) % 5;
        slen[2] = (sfc & 15) >>> 2;
        slen[3] = sfc & 3;
    }
    else if (sfc < 500)
    {
        sfc -= 400;
        slen[0] = Math.floor((sfc >>> 2) / 5);
        slen[1] = (sfc >>> 2) % 5;
        slen[2] = sfc & 3;
        row = 1;
    }
    else
    {
        sfc -= 500;
        slen[0] = Math.floor(sfc / 3);
        slen[1] = sfc % 3;
        row = 2;
        g.preflag = 1;
    }
    const counts = LSF_SCALEFACTORS[row][g.blockType !== 2 ? 0 : g.mixed ? 2 : 1];
    let index = 0;
    for (let group = 0; group < 4; group++)
    {
        for (let n = 0; n < counts[group]; n++, index++)
        {
            scale[base + index] = read(slen[group]);
            limit[index] = slen[group] > 0 ? (1 << slen[group]) - 1 : -1;
        }
    }
    for (; index < 40; index++)
    {
        scale[base + index] = 0;
        limit[index] = 0;
    }
    return g.compress & 1;
}

/**
 * Huffman decoding, 2.4.2.7 and 2.4.3.4.6: big values, then count1
 * quadruples, until the granule's bits end; into `raw`, coded order.
 *
 * @param {Granule} g @param {Int32Array} raw
 * @param {number} end  the bit the granule's code ends at
 */
function readSpectrum(g, raw, end){
    const { trees, count1Trees } = decoding();
    raw.fill(0);
    const big = Math.min(576, g.bigValues * 2);
    let line = 0;
    for (; line < big; line += 2)
    {
        const select = g.tables[line < g.region1 ? 0 : line < g.region2 ? 1 : 2];
        const table = TABLE_CODES[select];
        if (table === 0)
        {
            continue;
        }
        const linbits = TABLE_LINBITS[select];
        const symbol = readCode(trees[table]);
        const size = TABLE_SIZE[/** @type {keyof typeof TABLE_SIZE} */ (table)];
        let x = Math.floor(symbol / size);
        let y = symbol % size;
        if (linbits > 0 && x === 15)
        {
            x += read(linbits);
        }
        if (x !== 0 && read(1) === 1)
        {
            x = -x;
        }
        if (linbits > 0 && y === 15)
        {
            y += read(linbits);
        }
        if (y !== 0 && read(1) === 1)
        {
            y = -y;
        }
        raw[line] = x;
        raw[line + 1] = y;
    }
    const tree = count1Trees[g.count1Table];
    // A big values region of an odd pair count leaves the last quadruple
    // half past line 575: its first two lines are kept.
    // `at` moves inside readCode and read.
    // eslint-disable-next-line no-unmodified-loop-condition
    while (line < 576 && at < end)
    {
        const quad = readCode(tree);
        const values = [(quad >>> 3) & 1, (quad >>> 2) & 1, (quad >>> 1) & 1, quad & 1];
        for (let i = 0; i < 4; i++)
        {
            if (values[i] !== 0 && read(1) === 1)
            {
                values[i] = -1;
            }
        }
        // A quadruple that runs past the granule's bits is not part of it.
        if (at > end)
        {
            break;
        }
        for (let i = 0; i < 4 && line < 576; i++, line++)
        {
            raw[line] = values[i];
        }
    }
}

/**
 * Requantization, 2.4.3.4.7, and reordering, 2.4.3.4.8: from coded order in
 * `raw` to `lines` with a short band's windows interleaved, line 3f + w.
 * `nonzero[entry]` says whether a plan entry has any line that is not zero.
 *
 * @param {Granule} g @param {Int32Array} raw @param {Float32Array} lines
 * @param {number} base @param {Int32Array} scale @param {number} scaleBase
 * @param {Uint8Array} nonzero
 */
function requantize(g, raw, lines, base, scale, scaleBase, nonzero){
    const { pow43 } = decoding();
    lines.fill(0, base, base + 576);
    const plan = g.plan;
    const multiplier = g.scaleShift ? 1 : 0.5;
    let line = 0;
    for (let entry = 0; entry * 5 < plan.length; entry++)
    {
        const width = plan[entry * 5];
        const first = plan[entry * 5 + 1];
        const window = plan[entry * 5 + 2];
        const index = plan[entry * 5 + 3];
        const band = plan[entry * 5 + 4];
        const factor = index < 0 ? 0 : scale[scaleBase + index];
        const exponent = window < 0
            ? (g.globalGain - 210) / 4 - multiplier * (factor + (g.preflag ? PRETAB[band] : 0))
            : (g.globalGain - 210 - 8 * g.subblockGain[window]) / 4 - multiplier * factor;
        const gain = 2 ** exponent;
        let any = 0;
        for (let i = 0; i < width; i++, line++)
        {
            const value = raw[line];
            if (value === 0)
            {
                continue;
            }
            any = 1;
            const magnitude = value < 0 ? -value : value;
            const scaled = (magnitude < pow43.length ? pow43[magnitude] : magnitude ** (4 / 3))
                * gain;
            lines[base + (window < 0 ? first + i : 3 * (first + i) + window)] =
                value < 0 ? -scaled : scaled;
        }
        nonzero[entry] = any;
    }
}

/**
 * Stereo processing, 2.4.3.4.9.2-3 (and 13818-3 2.4.3.2 for intensity at
 * the lower rates): intensity stereo above the right channel's last band
 * with anything in it, per window for short bands; mid/side below it.
 *
 * @param {Granule} right @param {Float32Array} lines @param {boolean} ms @param {boolean} is
 * @param {boolean} lsf @param {Int32Array} scale @param {Int32Array} limit
 * @param {number} intensityScale @param {Uint8Array} nonzero
 */
function stereo(right, lines, ms, is, lsf, scale, limit, intensityScale, nonzero){
    /** @type {Uint8Array} lines taken by intensity stereo */
    const taken = INTENSITY_TAKEN;
    taken.fill(0);
    if (is)
    {
        const plan = right.plan;
        const entries = plan.length / 5;
        // The last entry with a line in it, for long bands and for each window.
        const last = [-1, -1, -1, -1];
        for (let entry = 0; entry < entries; entry++)
        {
            if (nonzero[entry])
            {
                last[plan[entry * 5 + 2] + 1] = entry;
            }
        }
        const shortSeen = last[1] >= 0 || last[2] >= 0 || last[3] >= 0;
        const io = intensityScale ? Math.SQRT1_2 : 2 ** -0.25;
        // The last band has no scalefactor: it takes the band below's
        // position when that one is intensity coded too, else the centre.
        const centre = lsf ? 0 : 3;
        const previous = [centre, centre, centre, centre];
        for (let entry = 0; entry < entries; entry++)
        {
            const width = plan[entry * 5];
            const first = plan[entry * 5 + 1];
            const window = plan[entry * 5 + 2];
            const index = plan[entry * 5 + 3];
            const slot = window + 1;
            // A mixed block's long part is intensity coded only when its
            // short part has nothing in the right channel.
            const coded = entry > last[slot] && !(window < 0 && shortSeen);
            let position = previous[slot];
            if (index >= 0)
            {
                position = scale[40 + index];
                const illegal = lsf ? position === limit[index] : position === 7;
                previous[slot] = !coded ? centre : illegal ? -1 : position;
                if (illegal)
                {
                    position = -1;
                }
            }
            if (!coded || position < 0)
            {
                continue;
            }
            let left = 1;
            let gainRight = 1;
            if (lsf)
            {
                if (position & 1)
                {
                    left = io ** ((position + 1) / 2);
                }
                else if (position > 0)
                {
                    gainRight = io ** (position / 2);
                }
            }
            else
            {
                const ratio = Math.tan(position * Math.PI / 12);
                left = position === 6 ? 1 : ratio / (1 + ratio);
                gainRight = position === 6 ? 0 : 1 / (1 + ratio);
            }
            for (let i = 0; i < width; i++)
            {
                const line = window < 0 ? first + i : 3 * (first + i) + window;
                const value = lines[line];
                lines[line] = value * left;
                lines[576 + line] = value * gainRight;
                taken[line] = 1;
            }
        }
    }
    if (ms)
    {
        for (let line = 0; line < 576; line++)
        {
            if (taken[line])
            {
                continue;
            }
            const mid = lines[line];
            const side = lines[576 + line];
            lines[line] = (mid + side) * Math.SQRT1_2;
            lines[576 + line] = (mid - side) * Math.SQRT1_2;
        }
    }
}
const INTENSITY_TAKEN = new Uint8Array(576);
const NONZERO = [new Uint8Array(40), new Uint8Array(40)];

/**
 * Alias reduction, IMDCT, overlap and frequency inversion, 2.4.3.4.9-10:
 * one channel's lines become 18 samples of each of 32 subbands, in place.
 *
 * @param {Granule} g @param {Float32Array} lines @param {number} base @param {Float32Array} overlap
 */
function hybrid(g, lines, base, overlap){
    const { aliasCs, aliasCa, windows, cos12, cos36 } = decoding();
    const short = g.blockType === 2;
    const boundaries = short ? (g.mixed ? 2 : 0) : 32;
    for (let sb = 1; sb < boundaries; sb++)
    {
        for (let i = 0; i < 8; i++)
        {
            const lower = base + sb * 18 - 1 - i;
            const upper = base + sb * 18 + i;
            const a = lines[lower];
            const b = lines[upper];
            lines[lower] = a * aliasCs[i] - b * aliasCa[i];
            lines[upper] = b * aliasCs[i] + a * aliasCa[i];
        }
    }
    const input = HYBRID_IN;
    const out = HYBRID_OUT;
    for (let sb = 0; sb < 32; sb++)
    {
        const first = base + sb * 18;
        let any = false;
        for (let k = 0; k < 18; k++)
        {
            input[k] = lines[first + k];
            any ||= input[k] !== 0;
        }
        out.fill(0);
        const type = short && !(g.mixed && sb < 2) ? 2 : g.mixed && sb < 2 ? 0 : g.blockType;
        // An IMDCT's first half is odd about its middle and its second half
        // even, x[n/2 - 1 - i] = -x[i] and x[3n/2 - 1 - i] = x[n + i]: the
        // middle half is all there is to compute. A subband with nothing in
        // it gives nothing but what overlaps from before.
        if (any && type === 2)
        {
            const window = windows[2];
            for (let w = 0; w < 3; w++)
            {
                for (let i = 3; i < 9; i++)
                {
                    let sum = 0;
                    for (let k = 0; k < 6; k++)
                    {
                        sum += input[3 * k + w] * cos12[i * 6 + k];
                    }
                    if (i < 6)
                    {
                        out[6 + 6 * w + i] += sum * window[i];
                        out[6 + 6 * w + 5 - i] -= sum * window[5 - i];
                    }
                    else
                    {
                        out[6 + 6 * w + i] += sum * window[i];
                        out[6 + 6 * w + 17 - i] += sum * window[17 - i];
                    }
                }
            }
        }
        else if (any)
        {
            const window = windows[type];
            for (let i = 9; i < 27; i++)
            {
                let sum = 0;
                for (let k = 0; k < 18; k++)
                {
                    sum += input[k] * cos36[i * 18 + k];
                }
                if (i < 18)
                {
                    out[i] = sum * window[i];
                    out[17 - i] = -sum * window[17 - i];
                }
                else
                {
                    out[i] = sum * window[i];
                    out[53 - i] = sum * window[53 - i];
                }
            }
        }
        const held = base + sb * 18;
        for (let i = 0; i < 18; i++)
        {
            let sample = out[i] + overlap[held + i];
            overlap[held + i] = out[18 + i];
            if ((sb & 1) && (i & 1))
            {
                sample = -sample;
            }
            lines[first + i] = sample;
        }
    }
}
const HYBRID_IN = new Float64Array(18);
const HYBRID_OUT = new Float64Array(36);
const SUBBANDS = new Float64Array(32);

/**
 * Polyphase synthesis, Annex A Figure A.2: one channel's 18 x 32 subband
 * samples into 576 samples, interleaved into `pcm`.
 *
 * @param {Float32Array} lines @param {number} base @param {Float32Array} synth
 * @param {Int32Array} words @param {number} ch @param {number} channels
 * @param {Int16Array} pcm @param {number} into  the granule's first sample frame
 */
function synthesize(lines, base, synth, words, ch, channels, pcm, into){
    const { matrix, synthesis } = decoding();
    const v = ch * 1024;
    let offset = words[SYNTH_AT + ch];
    for (let t = 0; t < 18; t++)
    {
        let top = 0;
        for (let k = 0; k < 32; k++)
        {
            const sample = lines[base + k * 18 + t];
            SUBBANDS[k] = sample;
            if (sample !== 0)
            {
                top = k + 1;
            }
        }
        offset = (offset - 64) & 1023;
        // N[32 - i] = -N[i] and N[96 - i] = N[i]: rows 0-16 and 48-63 are all
        // there is to compute; subbands above the last that is not zero add nothing.
        for (let i = 0; i < 64; i++)
        {
            if (i > 16 && i < 48)
            {
                continue;
            }
            let sum = 0;
            for (let k = 0; k < top; k++)
            {
                sum += matrix[i * 32 + k] * SUBBANDS[k];
            }
            synth[v + offset + i] = sum;
        }
        for (let i = 17; i <= 32; i++)
        {
            synth[v + offset + i] = -synth[v + offset + 32 - i];
        }
        for (let i = 33; i < 48; i++)
        {
            synth[v + offset + i] = synth[v + offset + 96 - i];
        }
        for (let j = 0; j < 32; j++)
        {
            let sum = 0;
            for (let i = 0; i < 16; i++)
            {
                sum += synthesis[j + 32 * i]
                    * synth[v + ((offset + 128 * (i >>> 1) + (i & 1) * 96 + j) & 1023)];
            }
            const sample = Math.round(sum * 32768);
            pcm[(into + t * 32 + j) * channels + ch] = sample > 32767 ? 32767
                : sample < -32768 ? -32768 : sample;
        }
    }
    words[SYNTH_AT + ch] = offset;
}

/**
 * Forgets what the stream carried: a seek. The next frames decode as a
 * stream's first ones do.
 *
 * @param {Uint8Array} state
 */
export function resetLayer3(state){
    state.fill(0, 0, LAYER3_STATE_BYTES);
}

/**
 * Decodes one whole layer III frame - header included - into
 * `samples × channels` interleaved samples at the start of `pcm`. A frame
 * that cannot be decoded - the bytes its main data reaches back to are not
 * held, as after a seek, or its code is broken - is written as silence and
 * answers false; its main data is kept for the frames after it all the same.
 *
 * @param {Uint8Array} state  `LAYER3_STATE_BYTES`, 4-aligned, zeros for a new stream
 * @param {Uint8Array} frame
 * @param {Int16Array} pcm
 * @returns {boolean}
 */
export function decodeLayer3Frame(state, frame, pcm){
    try
    {
        return decode(state, frame, pcm);
    }
    finally
    {
        // Either the input or the reservoir can be a view of a whole run.
        bits = EMPTY_BITS;
    }
}

/** @param {Uint8Array} state @param {Uint8Array} frame @param {Int16Array} pcm */
function decode(state, frame, pcm){
    const { buffer, byteOffset } = state;
    const words = new Int32Array(buffer, byteOffset + HEAD, HEAD_WORDS);
    const raw = new Int32Array(buffer, byteOffset + RAW, 576);
    const scale = new Int32Array(buffer, byteOffset + SCALE, SCALE_WORDS);
    const limit = new Int32Array(buffer, byteOffset + LIMIT, 40);
    const overlap = new Float32Array(buffer, byteOffset + OVERLAP, 2 * 576);
    const synth = new Float32Array(buffer, byteOffset + SYNTH, 2 * 1024);
    const lines = new Float32Array(buffer, byteOffset + LINES, 2 * 576);
    const reservoir = state.subarray(RESERVOIR, RESERVOIR + RESERVOIR_BYTES);

    const versionBits = (frame[1] >>> 3) & 3;
    const lsf = versionBits !== 3;
    const crc = (frame[1] & 1) === 0 ? 2 : 0;
    const rateIndex = (frame[2] >>> 2) & 3;
    const rate = (versionBits === 3 ? 0 : versionBits === 2 ? 3 : 6) + rateIndex;
    const mode = frame[3] >>> 6;
    const modeExtension = (frame[3] >>> 4) & 3;
    const channels = mode === 3 ? 1 : 2;
    const granules = lsf ? 1 : 2;
    const total = granules * 576 * channels;

    bits = frame;
    at = (4 + crc) * 8;
    const side = readSideInfo(lsf, channels, rate);
    const mainAt = at >>> 3;
    const mainLength = frame.length - mainAt;
    const held = words[HELD];
    if (mainLength < 0 || held + mainLength > RESERVOIR_BYTES || rateIndex === 3)
    {
        pcm.fill(0, 0, total);
        return false;
    }
    reservoir.set(frame.subarray(mainAt), held);
    const end = held + mainLength;
    const keep = ()=>{
        const kept = Math.min(end, RESERVOIR_REACH);
        reservoir.copyWithin(0, end - kept, end);
        words[HELD] = kept;
    };
    if (side.mainBegin > held)
    {
        keep();
        pcm.fill(0, 0, total);
        return false;
    }

    bits = reservoir.subarray(0, end);
    at = (held - side.mainBegin) * 8;
    const ms = mode === 1 && (modeExtension & 2) !== 0;
    const is = mode === 1 && (modeExtension & 1) !== 0;
    let ok = true;
    for (let gr = 0; gr < granules; gr++)
    {
        let intensityScale = 0;
        for (let ch = 0; ch < channels; ch++)
        {
            const g = side.granules[gr][ch];
            const start = at;
            if (lsf)
            {
                intensityScale = readLsfScalefactors(g, scale, ch * 40, limit, is && ch === 1);
            }
            else
            {
                readScalefactors(g, scale, ch * 40, side.scfsi[ch], gr);
            }
            if (g.part23 < at - start || start + g.part23 > end * 8)
            {
                ok = false;
                break;
            }
            readSpectrum(g, raw, start + g.part23);
            at = start + g.part23;
            requantize(g, raw, lines, ch * 576, scale, ch * 40, NONZERO[ch]);
        }
        if (!ok)
        {
            break;
        }
        if (channels === 2 && (ms || is))
        {
            stereo(side.granules[gr][1], lines, ms, is, lsf, scale, limit, intensityScale,
                NONZERO[1]);
        }
        for (let ch = 0; ch < channels; ch++)
        {
            hybrid(side.granules[gr][ch], lines, ch * 576, overlap);
            synthesize(lines, ch * 576, synth, words, ch, channels, pcm, gr * 576);
        }
    }
    keep();
    if (!ok)
    {
        pcm.fill(0, 0, total);
    }
    return ok;
}

/**
 * Whether every code table is a complete prefix code: Kraft's sum is one.
 * A mistyped length or code breaks it.
 *
 * @returns {number[]} the tables that are not
 */
export function incompleteTables(){
    return [...Object.entries(HUFFMAN_CODES), ['A', COUNT1_A], ['B', COUNT1_B]]
        .filter(([, codes])=>/** @type {number[]} */ (codes)
            .reduce((sum, entry)=>sum + 2 ** -(entry & 31), 0) !== 1)
        .map(([table])=>Number(table) || /** @type {any} */ (table));
}
