/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMemory } from '@bottlify/cellar';
import { rustModule } from '../../../../system/rust-module.js';
import { bitBlt } from '../reference/blit.js';
import { BI_BITFIELDS, BI_RGB, decodeDib, encodeDib, setDIBitsToDevice } from '../reference/dib.js';
import { SRCCOPY } from '../reference/rop.js';
import { createSurface, dibPitch, MONOCHROME, RGB_565 } from '../surface.js';
import { RASTER_32, RASTER_64 } from './raster.bytes.js';
import { createRaster } from './raster.js';

const HIGH = 2 ** 32;
const ROOM = 4093 * 4;
const DATA = 40960;
const BITS = 19;
const PIXELS = 18560;
const QUADS = 36864;
const PALETTE = QUADS + 1024;
const DEPTHS = [1, 4, 8, 16, 24, 32];

/** @typedef {ReturnType<typeof createRaster>} Raster */
/** @typedef {(below: number) => number} Pick */
/** @typedef {ReturnType<typeof fixture>} Side */
/** @typedef {Record<string, number>} Fields */

/** @param {number} seed @returns {Pick} */
function numbers(seed){
    return below=>{
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor(seed / HIGH * below);
    };
}

/** @param {Raster} raster @param {number} base @param {Fields} fields */
function set(raster, base, fields){
    for (const [name, value] of Object.entries(fields))
    {
        assert.ok(Object.hasOwn(raster.layout, name), name);
        raster.set(base + raster.layout[name], value);
    }
}

/** @param {number} at @param {number} colors */
function addresses(at, colors){
    return { lo: at >>> 0, hi: Math.floor(at / HIGH),
        palette_lo: colors >>> 0, palette_hi: Math.floor(colors / HIGH) };
}

/** @param {import('@bottlify/cellar').MemoryHandle} run @param {number} at */
function fixture(run, at){
    const raster = createRaster(run);
    const f = raster.layout;
    const cache = run.place(f.MATCH_BYTES, { name: 'raster' });
    const data = new Uint8Array(run.memory.buffer, at, DATA);
    const matches = new Uint8Array(run.memory.buffer, cache, f.MATCH_BYTES);
    const words = new Uint32Array(run.memory.buffer, raster.word * 4, f.WORDS);
    const kernel = rustModule(run.memory, RASTER_32, RASTER_64);
    const draw = /** @type {(...args: number[]) => number} */ (kernel.draw);
    return { raster, data, matches, words, f, draw, dispose(){
        run.give(cache);
        raster.dispose();
    } };
}

/** @param {Side} side @param {number} status @param {string} label */
function refused({ raster, data, matches, words }, status, label){
    const scratch = new Uint8Array(data.buffer, raster.room * 4, raster.room ? ROOM : 0);
    const before = [data.slice(), matches.slice(), scratch.slice(), words.slice()];
    if (status === raster.layout.UNSUPPORTED)
    {
        assert.throws(()=>raster.roomBytes(), /Unsupported raster/);
        assert.throws(()=>raster.draw(), /Unsupported raster/);
    }
    else
    {
        assert.equal(raster.draw(), status, label);
    }
    assert.deepEqual([data, matches, scratch, words], before, label);
}

/** @param {Uint8Array} data @param {Uint8Array} expected @param {string} label */
function equalBytes(data, expected, label){
    if (!Buffer.from(data.buffer, data.byteOffset, data.length).equals(expected))
    {
        const i = data.findIndex((byte, at)=>byte !== expected[at]);
        assert.fail(`${label} byte ${i} got ${data[i]}, expected ${expected[i]}`);
    }
}

/** @param {Side} side @param {Uint8Array} expected @param {number} answer
 * @param {string} label */
function compare({ data, raster, words, matches, f, draw }, expected, answer, label){
    const command = words.slice();
    const result = command.slice();
    if (command[f.operation] === f.DECODE_DIB && answer)
    {
        const depth = command[f.src + f.format];
        const rle = [1, 2].includes(command[f.compression]);
        result[f.dest + f.format] = rle || depth === 32 ? 32 : f.DECODED + depth;
    }
    const before = data.slice();
    const history = matches.slice();
    const scratch = new Uint8Array(data.buffer, raster.room * 4, ROOM).fill(0xcc);
    const required = raster.roomBytes();
    assert.ok(required >= 0 && required <= ROOM, label);
    assert.deepEqual(words, command, label);
    if (required)
    {
        assert.equal(draw(raster.word, raster.room, required - 1), f.NEED_ROOM, label);
        assert.deepEqual(words, command, label);
    }
    assert.deepEqual(matches, history);
    assert.deepEqual(data, before);
    assert.ok(scratch.every(byte=>byte === 0xcc));
    assert.equal(raster.draw(), answer, label);
    equalBytes(data, expected, label);
    assert.deepEqual(words, result, label);
    assert.ok(scratch.subarray(required).every(byte=>byte === 0xcc));
    const after = matches.slice();
    if (command[f.operation] !== f.SET_DIBITS_TO_DEVICE)
    {
        assert.deepEqual(after, history, label);
    }
    if (answer === 0)
    {
        assert.ok(scratch.every(byte=>byte === 0xcc));
    }
    const completed = scratch.slice();
    data.set(before);
    words.set(command);
    matches.set(history);
    scratch.fill(0xcc);

    // Physically withhold both planes and their palettes until the caller asks for each.
    for (const base of [f.src, f.dest])
    {
        raster.set(base + f.ready, 0);
        const at = command[base + f.hi] * HIGH + command[base + f.lo] - data.byteOffset;
        data.fill(0xba, at, at + command[base + f.bytes]);
        const table = command[base + f.palette_hi] * HIGH + command[base + f.palette_lo]
            - data.byteOffset;
        if (command[base + f.entries])
        {
            data.fill(0xdc, table, table + command[base + f.entries] * 4);
        }
    }
    for (const base of [f.src, f.dest])
    {
        const supplied = data.slice();
        const pending = words.slice();
        assert.equal(raster.draw(), base === f.src ? f.NEED_SRC : f.NEED_DEST, label);
        assert.deepEqual(data, supplied, label);
        assert.deepEqual(words, pending, label);
        assert.deepEqual(matches, history, label);
        assert.ok(scratch.every(byte=>byte === 0xcc));
        const at = command[base + f.hi] * HIGH + command[base + f.lo] - data.byteOffset;
        data.set(before.subarray(at, at + command[base + f.bytes]), at);
        const table = command[base + f.palette_hi] * HIGH + command[base + f.palette_lo]
            - data.byteOffset;
        if (command[base + f.entries])
        {
            data.set(before.subarray(table, table + command[base + f.entries] * 4), table);
        }
        raster.set(base + f.ready, 1);
    }
    assert.equal(raster.draw(), answer, label);
    equalBytes(data, expected, label);
    assert.deepEqual(words, result, label);
    assert.deepEqual(matches, after, label);
    assert.deepEqual(scratch, completed, label);
}

/** @param {number} width @param {number} height @param {number} bitCount
 * @param {number} [compression] */
function header(width, height, bitCount, compression = BI_RGB){
    return { size: 40, width, height, planes: 1, bitCount, compression, sizeImage: 0, clrUsed: 0 };
}

/** @param {number} depth @param {number} turn @param {Pick} pick */
function masksFor(depth, turn, pick){
    const fixed = depth === 16
        ? [[0xf800, 0x7e0, 31], [31, 0x3e0, 0x7c00], [0xf000, 0xff0, 15], [1, 6, 56]]
        : [[255, 0xff00, 0xff0000], [0xffc00000, 0x003ff000, 0xffc],
            [0x80000000, 0x7fffffff, 0], [0xffffffff, 0, 0]];
    return fixed[turn] ?? (turn === 4 ? [] : [pick(HIGH), pick(HIGH), pick(HIGH)]);
}

/**
 * @typedef {{header: ReturnType<typeof header>, operation: number, format: number,
 *     start: number, count: number, turn: number, masks?: number[], stream?: number[],
 *     entries?: number, collision?: boolean, extent?: number, sourceWidth?: number,
 *     sourceHeight?: number, clip?: import('../contract.js').Rect}} Request
 */

/** @param {Side} side @param {Pick} pick @param {Request} request */
function prepare(side, pick, request){
    const { raster, data, matches, f } = side;
    const { header: shape, operation, format, start, count, turn, masks, stream } = request;
    const { width, height, bitCount, compression } = shape;
    const rows = Math.abs(height);
    const encode = operation === f.ENCODE_DIB;
    const decode = operation === f.DECODE_DIB;
    const device = operation === f.SET_DIBITS_TO_DEVICE;
    const lines = device ? count : Math.max(0, Math.min(count, rows - start));
    const pitch = dibPitch(width, bitCount);
    const offset = pick(8);
    const bytes = offset + (request.extent ?? stream?.length ?? lines * pitch);
    const mono = format === f.MONO_DDB;
    const depth = mono ? 1 : format === f.RGB_565 ? 16 : format;
    const indexed = !mono && depth <= 8;
    const entries = request.entries ?? (bitCount > 8 ? 0
        : turn === 3 ? 1 + pick(1 << bitCount) : turn === 5 ? 256 : 1 << bitCount);
    const cols = request.sourceWidth
        ?? (decode || !turn ? width : Math.max(1, width + pick(9) - 4));
    const high = request.sourceHeight
        ?? (decode || !turn ? rows : Math.max(1, rows + pick(7) - 3));
    const stride = Math.ceil(cols * depth / 8) + pick(7);
    const origin = PIXELS + pick(4);
    const surfaceMasks = !decode && (format === 16 || format === 32) && turn >= 3
        ? masksFor(depth, turn - 2, pick) : undefined;
    const topDown = decode || pick(2) === 0;
    const alpha = turn !== 1;
    data.fill(0x9a);
    matches.fill(0);
    for (const [at, n] of [[BITS, bytes], [origin, stride * high], [QUADS, 2048]])
    {
        for (let i = 0; i < n; i++)
        {
            data[at + i] = pick(256);
        }
    }
    if (stream)
    {
        data.set(stream, BITS + offset);
    }
    const quads = new Uint32Array(data.buffer, data.byteOffset + QUADS, entries);
    if (request.collision)
    {
        quads.fill(4093);
        quads[255] = 0;
        const view = new DataView(data.buffer, data.byteOffset + origin);
        for (let x = 0; x < cols; x++)
        {
            view.setUint32(x * 4, (x & 1) * 4093, true);
        }
    }
    const expected = data.slice();
    const palette = mono ? [...MONOCHROME] : indexed
        ? Array.from(new Uint32Array(expected.buffer, PALETTE, 1 << depth)) : undefined;
    const surface = createSurface({ width: cols, height: high, bitCount: depth, pitch: stride,
        offset: origin, bytes: expected, topDown, alpha, palette, masks: surfaceMasks, mono,
        format: format === f.RGB_565 ? RGB_565 : undefined });
    const bits = expected.subarray(BITS, BITS + bytes);
    const image = { header: shape, bits, offset, colors: Array.from(quads), masks,
        startScan: start, scanLines: count };
    const clip = request.clip ?? (!encode && turn % 2 ? { left: pick(4) - 1, top: pick(3) - 1,
        right: cols - pick(4), bottom: high - pick(3) } : undefined);
    const args = { x: turn ? pick(9) - 4 : 0, y: turn ? pick(7) - 3 : 0,
        width: turn ? pick(width + 8) : width, height: turn ? pick(rows + 6) : rows,
        src_x: turn ? pick(9) - 4 : 0, src_y: turn ? pick(7) - 3 : 0 };
    raster.clear();
    set(raster, 0, { operation, compression, start_scan: start, scan_lines: count,
        bits_offset: offset, red_mask: masks?.[0] ?? 0, green_mask: masks?.[1] ?? 0,
        blue_mask: masks?.[2] ?? 0, no_alpha: Number(!alpha),
        surface_masked: Number(!!surfaceMasks), surface_red: surfaceMasks?.[0] ?? 0,
        surface_green: surfaceMasks?.[1] ?? 0, surface_blue: surfaceMasks?.[2] ?? 0,
        ...args, clipped: Number(!!clip), ...clip });
    const base = data.byteOffset;
    set(raster, encode ? f.dest : f.src, { id: 17, columns: width, rows: height,
        format: bitCount, pitch: stream || turn % 2 ? 0 : pitch, entries, ready: 1, bytes,
        ...addresses(base + BITS, base + QUADS) });
    set(raster, encode ? f.src : f.dest, { id: 23, columns: cols, rows: high, format,
        pitch: stride, bytes: stride * high, bottom_up: Number(!topDown), ready: 1,
        entries: indexed ? palette?.length ?? 0 : 0,
        matches: indexed && !encode ? matches.byteOffset / 4 : 0,
        ...addresses(base + origin, base + PALETTE) });
    if (encode)
    {
        return { expected, answer: encodeDib(surface, image) };
    }
    if (device)
    {
        const answer = setDIBitsToDevice({ dest: surface, image, clip, firstScan: start,
            scans: count, xDest: args.x, yDest: args.y, xSrc: args.src_x, ySrc: args.src_y,
            width: args.width, height: args.height });
        return { expected, answer };
    }
    const decoded = decodeDib(image);
    if (decoded)
    {
        for (let y = 0; y < rows; y++)
        {
            for (let x = 0; x < width; x++)
            {
                if (!clip || x >= clip.left && x < clip.right && y >= clip.top && y < clip.bottom)
                {
                    surface.write(x, y, decoded.read(x, y));
                }
            }
        }
    }
    return { expected, answer: Number(!!decoded) };
}

/** @param {Side} side */
function seeded(side){
    const { f } = side;
    const pick = numbers(0xc041b17);
    const formats = [...DEPTHS, f.MONO_DDB, f.RGB_565];
    const operations = [f.DECODE_DIB, f.ENCODE_DIB, f.SET_DIBITS_TO_DEVICE];
    for (const kind of [...DEPTHS, -16, -32])
    {
        for (const sign of [-1, 1])
        {
            for (let turn = 0; turn < 7; turn++)
            {
                const width = 8 + pick(19);
                const height = 6 + pick(10);
                const depth = Math.abs(kind);
                const shape = header(width, height * sign, depth, kind < 0 ? BI_BITFIELDS : BI_RGB);
                const masks = kind < 0 ? masksFor(depth, turn, pick) : undefined;
                const start = turn ? pick(height - 1) : 0;
                const count = turn === 6 ? 0 : turn === 2 ? height + 1
                    : turn ? 1 + pick(height - start) : height;
                for (const operation of operations)
                {
                    for (const format of operation === f.DECODE_DIB ? [32] : formats)
                    {
                        const args = { header: shape, operation, format,
                            start, count, turn, masks };
                        const { expected, answer } = prepare(side, pick, args);
                        compare(side, expected, answer, JSON.stringify(args));
                    }
                }
            }
        }
    }
}

/** @param {Side} side */
function compressed(side){
    const { f } = side;
    const pick = numbers(0x5ca11e);
    for (const depth of [4, 8])
    {
        const shape = header(13, 7, depth, depth === 4 ? 2 : 1);
        for (let turn = 0; turn < 48; turn++)
        {
            const stream = turn < 2
                ? [4, 0x71, 0, 2, 1, 1, 0, 5, 0x35, 0x62, 0x7f, 0, 0, 0,
                    29, 0xd3, 0, 0, 2, 1, 0, 1, 5, 1]
                : [0, 0, 2, pick(256), 0, 2, 1, 1, 0, 11,
                    ...Array.from({ length: pick(28) }, ()=>pick(256))];
            for (const operation of [f.DECODE_DIB, f.SET_DIBITS_TO_DEVICE])
            {
                const format = operation === f.DECODE_DIB ? 32 : DEPTHS[turn % DEPTHS.length];
                const args = { header: shape, start: 2, count: 3, format, operation, stream, turn };
                const { expected, answer } = prepare(side, pick, args);
                compare(side, expected, answer, JSON.stringify(args));
            }
        }
    }
}

/** @param {Side} side */
function shortage(side){
    const { f, raster, data, words } = side;
    const args = { header: header(4100, -1, 8), start: 0, count: 1, format: 32, collision: true,
        operation: f.ENCODE_DIB, turn: 0 };
    const { answer, expected } = prepare(side, numbers(823), args);
    assert.equal(raster.roomBytes(), ROOM);
    const before = data.slice();
    const command = words.slice();
    assert.equal(raster.draw(), f.NEED_ROOM);
    raster.reserve(ROOM - 1);
    const short = new Uint8Array(data.buffer, raster.room * 4, ROOM - 1).fill(0x73);
    assert.equal(raster.draw(), f.NEED_ROOM);
    assert.deepEqual(words, command);
    assert.deepEqual(data, before);
    assert.ok(short.every(v=>v === 0x73));
    raster.reserve(ROOM);
    compare(side, expected, answer, 'palette collisions and index 255');
    for (const operation of [f.DECODE_DIB, f.ENCODE_DIB, f.SET_DIBITS_TO_DEVICE])
    {
        const result = prepare(side, numbers(951), { ...args, header: header(7, 5, 4),
            operation, start: 1, count: 3, collision: false });
        const encode = operation === f.ENCODE_DIB;
        const field = (encode ? f.dest : f.src) + f.bytes;
        const bytes = raster.get(field);
        raster.set(field, bytes - 1);
        refused(side, encode ? f.NEED_DEST : f.NEED_SRC, 'one byte short');
        raster.set(field, bytes);
        compare(side, result.expected, result.answer, 'complete row supplied');
    }
}

/** @param {Side} side */
function invalid(side){
    const { raster, data, words, matches, f } = side;
    const pick = numbers(255);
    const base = { header: header(13, 8, 8), format: 32, start: 0, count: 8, turn: 0 };
    const at = data.byteOffset;
    for (const operation of [f.DECODE_DIB, f.ENCODE_DIB, f.SET_DIBITS_TO_DEVICE])
    {
        const encode = operation === f.ENCODE_DIB;
        const image = encode ? f.dest : f.src;
        const surface = encode ? f.src : f.dest;
        const format = operation === f.SET_DIBITS_TO_DEVICE ? 4 : 32;
        prepare(side, pick, { ...base, operation, format });
        const good = words.slice();
        /** @param {number} offset @param {Fields} edit @param {number} [status] */
        const reject = (offset, edit, status = f.BAD_RECORD)=>{
            words.set(good);
            set(raster, offset, edit);
            refused(side, status, JSON.stringify({ operation, offset, edit }));
        };
        /** @type {Fields[]} */
        const bad = [
            { pitch: 1 }, { id: 0 }, { ready: 2 }, { hi: -1 }, { hi: -1, lo: -3 },
            { hi: 0, lo: 0 }, { hi: 0, lo: raster.word * 4 + 4 },
            { hi: 0, lo: raster.room * 4 }, { entries: 257 }, { palette_hi: -1 },
            { bottom_up: 1 }, { rows: -0x80000000 }, { columns: 0x7fffffff },
            { matches: matches.byteOffset / 4 },
            { palette_lo: raster.word * 4, palette_hi: 0 },
            { palette_lo: raster.room * 4, palette_hi: 0 },
            { palette_lo: (at + BITS) >>> 0 }, { palette_lo: (at + PIXELS + 4) >>> 0 },
            { lo: (at + PIXELS + 4) >>> 0 },
        ];
        for (const edit of bad)
        {
            reject(image, edit);
        }
        reject(image, { hi: Math.floor(data.buffer.byteLength / HIGH),
            lo: data.buffer.byteLength >>> 0 });
        reject(surface, { lo: (at + QUADS + 4) >>> 0 });
        reject(surface, { lo: (at + BITS - 1) >>> 0 });
        reject(surface, { bytes: good[surface + f.bytes] - 1 });
        reject(surface, { format: 12 }, f.UNSUPPORTED);
        reject(0, { bits_offset: -1 });
        reject(0, { surface_masked: 2 });
        reject(0, { no_alpha: 2 });
        reject(0, { clipped: 2 });
        if (encode)
        {
            reject(0, { clipped: 1 }, f.UNSUPPORTED);
            // The bottom eight rows of a tall image miss the source. Top rows need their bytes.
            reject(image, { rows: 0x7fffffff, pitch: 0, columns: 0x0fffffff }, 0);
            reject(image, { rows: -0x7fffffff, pitch: 0, columns: 0x0fffffff }, f.NEED_DEST);
            words.set(good);
            set(raster, image, { rows: -17, pitch: 0, columns: 0x0fffffff });
            set(raster, surface, { rows: 17, bytes: 17 * good[surface + f.pitch] });
            raster.set(f.scan_lines, 17);
            refused(side, f.BAD_RECORD, 'DIB size overflows u32');
        }
        else if (format === 4)
        {
            reject(image, { hi: 0, lo: matches.byteOffset });
            reject(surface, { matches: 0 });
            reject(surface, { matches: (at + QUADS) / 4 });
            reject(0, { scan_lines: -1 }, f.UNSUPPORTED);
        }
        else
        {
            reject(surface, { format: 24 });
            reject(surface, { columns: 12 });
        }
    }
}

/** @param {Side} side */
function failures(side){
    const { raster, f } = side;
    const pick = numbers(550);
    const bits = new Uint8Array(512);
    const surface = createSurface({ width: 7, height: 5 });
    for (const operation of [f.DECODE_DIB, f.ENCODE_DIB, f.SET_DIBITS_TO_DEVICE])
    {
        const encode = operation === f.ENCODE_DIB;
        for (const shape of [header(0, 5, 8), header(-1, 5, 8), header(7, 0, 8),
            header(7, 5, 2), header(7, 5, 24, BI_BITFIELDS), header(7, -5, 8, 1),
            header(7, 5, 4, 1), header(7, 5, 8, 42)])
        {
            prepare(side, pick, { header: header(7, 5, 8), format: 32, operation,
                start: 0, count: 5, turn: 0 });
            const image = { header: shape, bits, colors: [0, 0xff] };
            assert.equal(decodeDib(image), null);
            assert.equal(encodeDib(surface, image), 0);
            assert.equal(setDIBitsToDevice({ dest: surface, image, xDest: 0, yDest: 0,
                xSrc: 0, ySrc: 0, width: 7, height: 5 }), 0);
            set(raster, encode ? f.dest : f.src,
                { columns: shape.width, rows: shape.height, format: shape.bitCount });
            raster.set(f.compression, shape.compression);
            refused(side, 0, JSON.stringify(shape));
        }
    }
    for (const depth of [1, 4, 8])
    {
        const args = { header: header(7, -5, depth), format: 32, start: 0,
            count: 5, turn: 0, entries: 0 };
        const empty = prepare(side, pick, { ...args, operation: f.DECODE_DIB });
        compare(side, empty.expected, empty.answer, 'no palette reads black');
        const result = prepare(side, pick, { ...args, operation: f.ENCODE_DIB });
        assert.equal(result.answer, 0);
        refused(side, 0, 'no palette for export');
    }
    for (const depth of [4, 8])
    {
        const args = { header: header(7, 5, depth, depth === 4 ? 2 : 1), format: 32,
            start: 0, count: 5, turn: 0, operation: f.ENCODE_DIB };
        assert.equal(prepare(side, pick, args).answer, 0);
        refused(side, 0, 'no RLE export');
    }
}

/** @param {Side} side @param {number} depth @param {boolean} rle */
function decodedBlit({ raster, f, words, matches, data }, depth, rle){
    const palette = [0, 0x040404];
    const base = data.byteOffset;
    const compression = rle ? (depth === 8 ? 1 : 2) : BI_RGB;
    const bits = rle ? new Uint8Array([1, 0, 0, 1]) : new Uint8Array(4);
    const src = decodeDib({ header: header(1, 1, depth, compression), colors: palette, bits });
    assert.ok(src);
    const dest = createSurface({ width: 1, height: 1, bitCount: 8, palette });
    dest.bytes.fill(0x99);
    const answer = bitBlt({ src, dest, x: 0, y: 0, width: 1, height: 1, rop: SRCCOPY });
    assert.equal(dest.bytes[0], Number(rle || depth > 8));

    data.fill(0x99);
    matches.fill(0);
    data.set(bits, BITS);
    new Uint32Array(data.buffer, base + QUADS, 2).set(palette);
    const common = { ready: 1, columns: 1, rows: 1, pitch: 4, bytes: 4 };
    raster.clear();
    set(raster, 0, { operation: f.DECODE_DIB, scan_lines: 1, compression });
    set(raster, f.src, { ...common, id: 1, format: depth, entries: 2, pitch: rle ? 0 : 4,
        ...addresses(base + BITS, base + QUADS) });
    set(raster, f.dest, { ...common, id: 2, format: 32, ...addresses(base + PIXELS, 0) });
    assert.equal(raster.draw(), 1);
    assert.equal(new Uint32Array(data.buffer, base + PIXELS, 1)[0], src.read(0, 0));
    // Bind exactly the returned descriptor, without reconstructing the depth from the header.
    words.copyWithin(f.src, f.dest, f.dest + f.SURFACE_WORDS);
    set(raster, 0, { operation: f.BIT_BLT, width: 1, height: 1, rop: SRCCOPY });
    set(raster, f.dest, { ...common, id: 3, format: 8, entries: 2, matches: matches.byteOffset / 4,
        ...addresses(base + PIXELS + 4, base + QUADS) });
    assert.equal(raster.draw(), Number(answer));
    assert.equal(data[PIXELS + 4], dest.bytes[0], `decoded depth ${depth}, RLE ${rle}`);
    const sourceDepth = src.depth ?? 32;
    assert.equal(words[f.src + f.format], sourceDepth < 32 ? f.DECODED + sourceDepth : 32);
}

/** @param {Side} side */
function packedRow(side){
    const { data, f, raster } = side;
    const colors = [0x111111, 0x222222, 0x333333];
    const bits = new Uint8Array([0x21, 0x00]);
    const decoded = decodeDib({ header: header(3, -1, 4), bits, colors });
    assert.ok(decoded);
    assert.deepEqual([...new Uint32Array(decoded.bytes.buffer)], [colors[2], colors[1], colors[0]]);
    data.fill(0x87);
    data.set(bits, BITS);
    const base = data.byteOffset;
    new Uint32Array(data.buffer, base + QUADS, 3).set(colors);
    raster.clear();
    set(raster, 0, { operation: f.DECODE_DIB, scan_lines: 1 });
    set(raster, f.src, { id: 1, ready: 1, columns: 3, rows: -1, pitch: 4, format: 4,
        entries: 3, bytes: 1, ...addresses(base + BITS, base + QUADS) });
    set(raster, f.dest, { id: 2, ready: 1, columns: 3, rows: 1, pitch: 12, format: 32,
        bytes: 12, ...addresses(base + PIXELS, 0) });
    refused(side, f.NEED_SRC, 'missing low byte of packed row');
    raster.set(f.src + f.bytes, bits.length);
    const expected = data.slice();
    expected.set(decoded.bytes, PIXELS);
    compare(side, expected, 1, 'last row ends after the third nibble');
}

/** @param {Side} side */
function liveRle(side){
    const { data, raster, f, matches } = side;
    const base = data.byteOffset;
    const palette = Array.from({ length: 256 }, (_, i)=>i);
    const dest = createSurface({ width: 256, height: 2, bitCount: 8, palette });
    const table = new Uint32Array(data.buffer, base + PALETTE, 256);
    const colors = new Uint32Array(data.buffer, base + QUADS, 256);
    const row = Uint8Array.from(palette);
    data.fill(0);
    matches.fill(0);
    raster.clear();
    set(raster, 0, { operation: f.SET_DIBITS_TO_DEVICE, width: 256, height: 1, scan_lines: 1 });
    set(raster, f.src, { id: 1, columns: 256, rows: 1, bytes: 256, format: 8, ready: 1,
        entries: 256, ...addresses(base + BITS, base + QUADS) });
    set(raster, f.dest, { id: 2, columns: 256, rows: 2, pitch: 256, bytes: 512, ready: 1,
        format: 8, entries: 256, matches: matches.byteOffset / 4,
        ...addresses(base + PIXELS, base + PALETTE) });
    data.set(row, BITS);
    const at = { xDest: 0, yDest: 0, xSrc: 0, ySrc: 0, dest };
    for (let k = 0; k < 16; k++)
    {
        palette.forEach((_, i)=>{ palette[i] = 256 * k + i; });
        table.set(palette);
        colors.set(palette);
        const image = { header: header(256, 1, 8), bits: row, colors: palette };
        const answer = setDIBitsToDevice({ ...at, width: 256, height: 1, image });
        assert.equal(raster.draw(), answer);
        assert.deepEqual(data.subarray(PIXELS, PIXELS + 512), dest.bytes);
    }
    assert.equal(new Uint32Array(matches.buffer, matches.byteOffset, 1)[0], 4096);
    table[0] = palette[0] = 4095;
    const bits = new Uint8Array([1, 0, 0, 0, 1, 1, 0, 1]);
    const image = { header: header(1, 2, 8, 1), colors: [4095, 0xffffff], bits };
    colors.set(image.colors);
    data.set(bits, BITS);
    set(raster, 0, { compression: 1, width: 1, height: 2, scan_lines: 2 });
    set(raster, f.src, { columns: 1, rows: 2, entries: 2, bytes: bits.length });
    const answer = setDIBitsToDevice({ ...at, image, width: 1, height: 2, scans: 2 });
    assert.equal(dest.bytes[256], 0);
    const expected = data.slice();
    expected.set(dest.bytes, PIXELS);
    compare(side, expected, answer, 'top miss clears the old bottom match at index 255');
    assert.equal(raster.roomBytes(), 16);
    assert.equal(new Uint32Array(matches.buffer, matches.byteOffset, 1)[0], 1);
}

/** @param {Side} side */
function rowEnds(side){
    const { raster, f } = side;
    const pick = numbers(0x20dd);
    for (const depth of DEPTHS)
    {
        const pitch = dibPitch(11, depth);
        for (const sign of [-1, 1])
        {
            for (const operation of [f.DECODE_DIB, f.ENCODE_DIB, f.SET_DIBITS_TO_DEVICE])
            {
                for (const trimmed of [false, true])
                {
                    const encode = operation === f.ENCODE_DIB;
                    const columns = trimmed ? 3 : 11;
                    const rows = trimmed && (!encode || sign < 0) ? 2 : 3;
                    const extent = pitch * (rows - 1) + Math.ceil(columns * depth / 8);
                    const clip = trimmed && !encode ? { left: 1, right: columns,
                        top: sign < 0 ? 1 : 2, bottom: sign < 0 ? 3 : 4 } : undefined;
                    const args = { header: header(11, sign * 5, depth), operation, start: 1,
                        count: 3, format: 32, turn: 0, extent, clip,
                        sourceWidth: encode ? columns : undefined,
                        sourceHeight: encode && trimmed ? 3 : undefined };
                    const { expected, answer } = prepare(side, pick, args);
                    const field = (encode ? f.dest : f.src) + f.bytes;
                    const end = raster.get(field);
                    const label = JSON.stringify(args);
                    raster.set(field, end - 1);
                    refused(side, encode ? f.NEED_DEST : f.NEED_SRC, label);
                    raster.set(field, end);
                    compare(side, expected, answer, label);
                }
            }
        }
    }
}

for (const wide of [false, true])
{
    test(`DIB rows in shared ${wide ? 64 : 32}-bit memory`, async t=>{
        const run = await createMemory({ memory: { hot: 32 << 20, reserve: wide ? HIGH : 0 },
            threads: 2, small: 1 << 16 });
        const low = run.place(DATA, { name: 'raster' });
        const placed = wide ? run.place(HIGH, { reaching: true, name: 'raster' }) : 0;
        const at = low + (wide ? HIGH : 0);
        if (wide)
        {
            run.reach(placed, at - placed, at - placed + DATA);
        }
        const side = fixture(run, at);
        const guard = new Uint8Array(run.memory.buffer, low, DATA).fill(0xc5);
        try
        {
            assert.equal(run.address, wide ? 'i64' : 'i32');
            assert.equal(side.f.ADDRESS_BYTES, wide ? 8 : 4);
            const { f } = side;
            const fields = ['compression', 'red_mask', 'green_mask', 'blue_mask', 'bits_offset',
                'start_scan', 'scan_lines', 'no_alpha', 'surface_masked', 'surface_red',
                'surface_green', 'surface_blue'];
            assert.deepEqual(fields.map(name=>f[name]), fields.map((_, i)=>f.rop + i));
            assert.ok(f.surface_blue < f.WORDS);
            await t.test('short rows and palette scratch', ()=>shortage(side));
            side.raster.reserve(ROOM);
            await t.test('decoded DIB depth through BitBlt', ()=>{
                for (const depth of [8, 1, 4, 16, 24, 32])
                {
                    decodedBlit(side, depth, false);
                    if (depth === 4 || depth === 8)
                    {
                        decodedBlit(side, depth, true);
                    }
                }
            });
            await t.test('packed row without final padding', ()=>packedRow(side));
            await t.test('exact last bytes after stride, scans and clip', ()=>rowEnds(side));
            await t.test('RLE on a full live palette cache', ()=>liveRle(side));
            await t.test('ranges, aliases and command checks', ()=>invalid(side));
            await t.test('nonconvertible headers and missing palettes', ()=>failures(side));
            await t.test('BI_RGB and BI_BITFIELDS', ()=>seeded(side));
            await t.test('RLE4 and RLE8', ()=>compressed(side));
            if (wide)
            {
                assert.ok(guard.every(byte=>byte === 0xc5));
            }
        }
        finally
        {
            side.dispose();
            run.give(low);
            if (wide)
            {
                run.give(placed);
            }
            run.close();
        }
    });
}
