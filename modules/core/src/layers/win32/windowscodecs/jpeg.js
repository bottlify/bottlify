/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The JPEG files this build writes: baseline, with the tables ITU-T T.81 gives as its examples
 * (annex K), the divisors scaled by the quality asked. The picture's data is the crate's beside
 * (`jpeg-rust`); this is the file around it.
 */

import { bufferReaching } from '@bottlify/cellar';
import { rustModule } from '../../../system/rust-module.js';
import { putRow } from './formats.js';
import { JPEG_WRITER_32, JPEG_WRITER_64 } from './jpeg-rust/jpeg.bytes.js';

/** @typedef {import('./encode.js').Encodable} Encodable */
/** @typedef {import('./encode.js').Encoding} Encoding */
/** @typedef {import('./encode.js').Put} Put */
/** @typedef {import('../images-rust/commands.js').Run} Run */
/** @typedef {{ quality?: number, sampling?: readonly [across: number, down: number] }} Asked
 * `quality` from 0 to 1, 0.9 where none is said; `sampling`, the points that share a colour. */

/** The places of `Work`'s fields, in words, and what works on it: a place is told in words too.
 * @typedef {Record<'shape' | 'dc_codes' | 'ac_codes' | 'divisors' | 'order', () => number>
 *     & Record<'row' | 'strip' | 'code' | 'finish', (place: number) => number>
 *     & { take: (place: number, y: number) => void,
 *         room: (width: number, step: number, across: number, down: number) => number }} Writer */

const QUALITY = 0.9;
const HALVED = /** @type {const} */ ([2, 2]);
const WHOLE = /** @type {const} */ ([1, 1]);

/** Where a block's coefficients lie in the order they are written: along the diagonals, every
 * other one up. */
const ORDER = Array.from({ length: 64 }, (_, at)=>at).sort((a, b)=>{
    const [p, q] = [(a >> 3) + (a & 7), (b >> 3) + (b & 7)];
    return p - q || (p & 1 ? a - b : b - a);
});

/** Table K.1 and K.2's divisors: luma's, and the colour differences'. */
const DIVISORS = [
    [16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55,
        14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62,
        18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92,
        49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99],
    [17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99,
        24, 26, 56, 99, 99, 99, 99, 99, 47, 66, 99, 99, 99, 99, 99, 99,
        ...new Array(32).fill(99)],
];

/** @param {string} text  bytes in hexadecimal */
const bytesOf = text=>Uint8Array.from(text.replace(/\s/g, '').match(/../g) ?? [],
    pair=>parseInt(pair, 16));

/** Tables K.3 to K.6: how many codes there are of each length, and what each code is for. */
const CODES = [
    { to: 0x00, counts: bytesOf('00010501010101010100000000000000'),
        values: bytesOf('000102030405060708090a0b') },
    { to: 0x10, counts: bytesOf('0002010303020403050504040000017d'), values: bytesOf(`
        01020300041105122131410613516107227114328191a1082342b1c11552d1f0
        2433627282090a161718191a25262728292a3435363738393a434445464748494a
        535455565758595a636465666768696a737475767778797a838485868788898a
        92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6b7b8b9bac2c3c4c5c6
        c7c8c9cad2d3d4d5d6d7d8d9dae1e2e3e4e5e6e7e8e9eaf1f2f3f4f5f6f7f8f9
        fa`) },
    { to: 0x01, counts: bytesOf('00030101010101010101010000000000'),
        values: bytesOf('000102030405060708090a0b') },
    { to: 0x11, counts: bytesOf('00020102040403040705040400010277'), values: bytesOf(`
        0001020311040521310612415107617113223281081442 91a1b1c109233352f0
        156272d10a162434e125f11718191a262728292a35363738393a434445464748
        494a535455565758595a636465666768696a737475767778797a828384858687
        88898a92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6b7b8b9bac2c3
        c4c5c6c7c8c9cad2d3d4d5d6d7d8d9dae2e3e4e5e6e7e8e9eaf2f3f4f5f6f7f8
        f9fa`) },
];

/** The marker of a file's end. */
const END = Uint8Array.of(0xff, 0xd9);

/** One for a run's memory. @type {WeakMap<object, Writer>} */
const linked = new WeakMap();

/** @param {Run} run */
function writerOf(run){
    const known = linked.get(run.memory)
        ?? /** @type {Writer} */ (/** @type {unknown} */ (
            rustModule(run.memory, JPEG_WRITER_32, JPEG_WRITER_64)));
    linked.set(run.memory, known);
    return known;
}

/** A table's divisors at a quality: as it is at a half, all ones at 1. @param {number} quality */
const divisorsAt = quality=>{
    const percent = Math.min(100, Math.max(1, Math.round(quality * 100)));
    const scale = percent < 50 ? 5000 / percent : 200 - percent * 2;
    return DIVISORS.map(table=>table.map(value=>
        Math.min(255, Math.max(1, Math.floor((value * scale + 50) / 100)))));
};

/** A marker's segment: its length is of what follows the marker.
 * @param {number} marker @param {ArrayLike<number>} body */
const segment = (marker, body)=>
    [0xff, marker, body.length + 2 >> 8, body.length + 2 & 255, ...Array.from(body)];
/** @param {number} value */
const highFirst = value=>[value >> 8 & 255, value & 255];

/**
 * All that comes before the picture's data.
 *
 * @param {Encodable} image @param {number[][]} divisors @param {readonly [number, number]} sampling
 */
function headOf({ width, height, grey, dpi }, divisors, [across, down]){
    const kinds = grey ? 1 : 3;
    const said = dpi && dpi.every(value=>value > 0) ? dpi.map(Math.round) : [96, 96];
    return Uint8Array.from([0xff, 0xd8,
        ...segment(0xe0, [...bytesOf('4a46494600'), 1, 1, 1, ...said.flatMap(highFirst), 0, 0]),
        ...divisors.slice(0, grey ? 1 : 2).flatMap((table, at)=>
            segment(0xdb, [at, ...ORDER.map(place=>table[place])])),
        ...segment(0xc0, [8, ...highFirst(height), ...highFirst(width), kinds,
            ...Array.from({ length: kinds }, (_, at)=>
                [at + 1, at === 0 ? across << 4 | down : 0x11, at === 0 ? 0 : 1]).flat()]),
        ...CODES.slice(0, grey ? 2 : 4).flatMap(({ to, counts, values })=>
            segment(0xc4, [to, ...counts, ...values])),
        ...segment(0xda, [kinds, ...Array.from({ length: kinds }, (_, at)=>
            [at + 1, at === 0 ? 0 : 0x11]).flat(), 0, 63, 0])]);
}

/** The transform's own scale along one side of a block. */
const SCALES = Array.from({ length: 8 }, (_, at)=>
    (at === 0 ? 1 : Math.cos(at * Math.PI / 16) * Math.SQRT2));

/**
 * A JPEG file of a picture of 8 bits grey, or 24 or 32 blue, green and red.
 *
 * Its data is made twice, for its size and for its bytes: a strip of it is all that is kept, in
 * the run's memory, and only while it is made.
 *
 * @param {Encodable} image @param {Run | undefined} run @param {Asked} [asked]
 * @returns {Encoding}
 */
export function jpegEncoding(image, run, { quality = QUALITY, sampling = HALVED } = {}){
    if (!run)
    {
        throw new Error('jpeg: a picture is written in the run\'s memory, and there is no run');
    }
    const { width, height, rows, grey, bpp } = image;
    const [across, down] = grey ? WHOLE : sampling;
    const divisors = divisorsAt(quality);
    const head = headOf(image, divisors, [across, down]);
    const writer = writerOf(run);
    const shape = /** @type {const} */ ([width, bpp / 8, across, down]);

    /** @param {Uint32Array} words  `Work`, zeros */
    const fill = words=>{
        words.set(shape, writer.shape());
        words.set(ORDER, writer.order());
        const floats = new Float32Array(words.buffer, words.byteOffset, words.length);
        divisors.forEach((table, kind)=>table.forEach((value, at)=>{
            floats[writer.divisors() + kind * 64 + at] =
                1 / (value * 8 * SCALES[at >> 3] * SCALES[at & 7]);
        }));
        for (const { to, counts, values } of CODES)
        {
            const first = to >> 4 ? writer.ac_codes() + (to & 1) * 256
                : writer.dc_codes() + (to & 1) * 16;
            let [code, at] = [0, 0];
            counts.forEach((count, length)=>{
                for (let i = 0; i < count; i++)
                {
                    words[first + values[at++]] = code++ << 8 | length + 1;
                }
                code <<= 1;
            });
        }
    };

    /** The picture's data, a strip at a time. @param {(bytes: Uint8Array) => void} give */
    const data = give=>{
        const room = writer.room(...shape);
        const start = run.place(room, { name: 'jpeg' });
        try
        {
            const place = new Uint8Array(bufferReaching(run.memory, start + room), start, room)
                .fill(0);
            fill(new Uint32Array(place.buffer, start, room >> 2));
            const at = start / 4;
            const row = place.subarray(writer.row(at));
            const strip = place.subarray(writer.strip(at));
            for (let top = 0; top < height; top += 8 * down)
            {
                for (let y = 0; y < 8 * down; y++)
                {
                    const from = Math.min(height - 1, top + y);
                    putRow(row, 0, typeof rows === 'function' ? rows(from) : rows[from],
                        width * bpp / 8);
                    writer.take(at, y);
                }
                give(strip.subarray(0, writer.code(at)));
            }
            give(strip.subarray(0, writer.finish(at)));
        }
        finally
        {
            run.give(start);
        }
    };
    let bytes = 0;
    data(strip=>{
        bytes += strip.length;
    });
    return { size: head.length + bytes + END.length, write: put=>{
        const pass = (/** @type {Uint8Array} */ piece)=>put(piece.length, part=>part.set(piece));
        pass(head);
        data(pass);
        pass(END);
    } };
}
