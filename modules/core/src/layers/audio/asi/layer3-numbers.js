/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What MPEG audio layer III is decoded by, worked out of its tables (`layer3-tables.js`): the codes
 * as trees, the cosines and windows of its transforms, and the order a granule's lines are coded
 * in. Section numbers are ISO/IEC 11172-3's.
 *
 * cold: worked out once a run, with its first frame
 */

import {
    ALIAS, BANDS_LONG, BANDS_SHORT, COUNT1_A, COUNT1_B, HUFFMAN_CODES, LSF_SCALEFACTORS, PRETAB,
    SLEN, TABLE_CODES, TABLE_LINBITS, WINDOW,
} from './layer3-tables.js';

/**
 * A prefix code as a tree: node n's children at 2n and 2n + 1, an inner node
 * by its index, a leaf as -(symbol + 1), a code the table lacks as 0.
 *
 * @param {number[]} codes  `hcod << 5 | hlen` by symbol
 */
export function codeTree(codes){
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
export const TABLE_SIZE = { 1: 2, 2: 3, 3: 3, 5: 4, 6: 4, 7: 6, 8: 6, 9: 6, 10: 8, 11: 8, 12: 8,
    13: 16, 15: 16, 16: 16, 24: 16 };

/** |i|^(4/3) for every value the largest table and linbits can code. */
export const powers = ()=>Float64Array.from({ length: 8207 }, (_, i)=>i ** (4 / 3));

/** 2.4.3.4.10.2: the IMDCT's cosines, 36-point and 12-point. */
export const cosines = (/** @type {number} */ points)=>{
    const lines = points / 2;
    return Float64Array.from({ length: points * lines }, (_, at)=>Math.cos(Math.PI / (2 * points)
        * (2 * Math.floor(at / lines) + 1 + lines) * (2 * (at % lines) + 1)));
};

/** 2.4.3.4.10.3: the windows by block type (2's is one short window, 12 long). */
export const windowOf = (/** @type {number} */ type)=>{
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
export function synthesisWindow(){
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
export function bandPlan(rate, kind){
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

/** Annex A, Figure A.2: the synthesis matrixing N[i][k]. */
export const matrixing = ()=>Float64Array.from({ length: 64 * 32 }, (_, at)=>
    Math.cos((16 + (at >> 5)) * (2 * (at & 31) + 1) * Math.PI / 64));

/** 2.4.3.4.9: a butterfly of alias reduction, its cosine and its sine. @param {number} c */
export const butterfly = c=>[1 / Math.sqrt(1 + c * c), c / Math.sqrt(1 + c * c)];

/** A gain is a power of two in quarters: the least a granule's come to, and how many there are. */
const LEAST_GAIN = -402;
const GAINS = 448;

/** @param {number} count @param {(at: number) => number} make */
const list = (count, make)=>Array.from({ length: count }, (_, at)=>make(at));

/**
 * The `rows` named of a matrix as wide as `width`, a column after another; -1 is a row of zeros.
 *
 * @param {Float64Array} matrix @param {number} width @param {number[]} rows
 */
const byColumns = (matrix, width, rows)=>list(width, column=>column)
    .flatMap(column=>rows.map(row=>(row < 0 ? 0 : matrix[row * width + column])));

/**
 * The numbers decoding reads, as the decoder has them laid out (`TREES` on, in its source): the
 * words, the doubles, then the trees and the plans the words say the places of.
 *
 * @returns {Uint8Array}
 */
export function layer3Numbers(){
    const trees = new Map(Object.entries(HUFFMAN_CODES).map(([table, codes])=>
        [Number(table), codeTree(codes)]));
    const quads = [COUNT1_A, COUNT1_B].map(codeTree);
    const plans = BANDS_LONG.flatMap((_, rate)=>/** @type {const} */ (['long', 'short', 'mixed'])
        .map(kind=>bandPlan(rate, kind)));
    const ratio = (/** @type {number} */ position)=>Math.tan(position * Math.PI / 12);
    const doubles = [
        ...powers(),
        // Of an IMDCT the middle half of the rows is computed, several at once.
        ...byColumns(cosines(36), 18, list(18, row=>row + 9)),
        ...byColumns(cosines(12), 6, list(6, row=>row + 3)),
        ...[0, 1, 2, 3].flatMap(type=>[...windowOf(type)]),
        ...ALIAS.map(c=>butterfly(c)[0]), ...ALIAS.map(c=>butterfly(c)[1]),
        ...byColumns(matrixing(), 32, [...list(33, row=>(row < 17 ? row : row + 31)), -1]),
        ...synthesisWindow(),
        ...list(GAINS, at=>2 ** ((at + LEAST_GAIN) / 4)),
        // Intensity stereo by position, each side's share: MPEG-1's, then the lower rates' powers.
        ...list(16, at=>(at === 6 ? 1 : ratio(at) / (1 + ratio(at)))),
        ...list(16, at=>(at === 6 ? 0 : 1 / (1 + ratio(at)))),
        ...[2 ** -0.25, Math.SQRT1_2].flatMap(io=>list(17, at=>io ** at)),
    ];
    const wordCount = 32 * 3 + 2 + 27 * 2 + BANDS_LONG.length * 23 + 32 + 6 * 3 * 4 + 22 + 1;
    let end = wordCount * 4 + doubles.length * 8;
    /** @type {Map<Int32Array, number>} */
    const placed = new Map();
    for (const tail of [...trees.values(), ...quads, ...plans])
    {
        placed.set(tail, end);
        end += tail.byteLength;
    }
    const at = (/** @type {Int32Array | undefined} */ tail)=>(tail ? placed.get(tail) ?? 0 : 0);
    const words = [
        ...TABLE_CODES.map(table=>at(trees.get(table))),
        ...TABLE_CODES.map(table=>/** @type {Record<number, number>} */ (TABLE_SIZE)[table] ?? 0),
        ...TABLE_LINBITS, ...quads.map(at), ...plans.map(at), ...plans.map(plan=>plan.length / 5),
        ...BANDS_LONG.flat(), ...SLEN.flat(), ...LSF_SCALEFACTORS.flat(2), ...PRETAB, 0,
    ];
    if (words.length !== wordCount)
    {
        throw new Error(`layer III: ${words.length} words of numbers, not ${wordCount}`);
    }
    const bytes = new Uint8Array(end);
    new Int32Array(bytes.buffer, 0, wordCount).set(words);
    new Float64Array(bytes.buffer, wordCount * 4, doubles.length).set(doubles);
    placed.forEach((from, tail)=>new Int32Array(bytes.buffer, from, tail.length).set(tail));
    return bytes;
}
