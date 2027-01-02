/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMemory } from '@bottlify/cellar';
import { PARTS, sourceDigest } from '../../../../../scripts/build-rust-bytes.mjs';
import { lineDdaPoints } from '../../../win32/gdi32/drawing.js';
import { painted } from '../../../win32/gdi32/fixtures.test.js';
import { createGdiDrawing } from '../reference/context.js';
import { encodeDib, stretchDIBits } from '../reference/dib.js';
import { SRCCOPY } from '../reference/rop.js';
import { createPainter } from '../reference/shapes.js';
import { createSurface, dibPitch } from '../surface.js';
import { extTextOut } from '../reference/text.js';
import { textExtent } from '../glyphs.js';
import { SOURCE_SHA256 } from './raster.bytes.js';
import { createGdiRaster } from './raster.js';

/** gdi32 over the JavaScript the crate is compared with. */
const JAVASCRIPT = { draws: createGdiDrawing };

const HIGH = 2 ** 32;
const SIZE = 196608;
const ROOM = 131072;
const DATA = 2048;
const OUT = 41;
const IN = 4099;
const MASK = 8195;
const INFO = 9001;
const PAL = 12003;
const COLORS = 13509;
const LOG = 15011;
const CLIP = 16523;
const RESULT = 17021;
const TILE = 19000;
const PATH = 20000;
const CACHE = 32768;
const SECOND = 69632;
const W = 15;
const H = 11;
const PIECES = [
    { left: 1, top: 0, right: 6, bottom: 6 },
    { left: 8, top: 0, right: 14, bottom: 6 },
    { left: 0, top: 6, right: 15, bottom: 10 },
];

/** @typedef {ReturnType<typeof fixture>} Side */
/** @typedef {Record<string, number>} Fields */
/** @typedef {(n: number) => number} Pick */
/** @typedef {ReturnType<typeof createSurface>} Surface */

/** @param {number} state @returns {Pick} */
function random(state){
    return n=>{
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return Math.floor(state / HIGH * n);
    };
}

/** @param {import('@bottlify/cellar').MemoryHandle} run @param {number} at */
function fixture(run, at){
    const raster = createGdiRaster(run);
    const f = raster.layout;
    const all = new Uint8Array(run.memory.buffer, at, SIZE).fill(0xc3);
    const words = new Uint32Array(all.buffer, at, f.GDI_WORDS);
    const data = all.subarray(DATA, CACHE);
    const view = new DataView(data.buffer, data.byteOffset, data.length);
    assert.ok(words.byteLength < DATA);
    assert.equal(f.dc, f.VECTOR_WORDS);
    assert.equal(f.source_dc, f.dc + f.MAP_WORDS);
    assert.equal(f.GLYPH_BYTES, 40);
    assert.equal(f.GDI_WORDS, f.value + 1);
    assert.equal(f.GDI_V1_VERSION, 0x47444901);
    assert.equal(f.GDI_VERSION, 0x47444902);
    assert.equal(f.pen_tile_masks, f.dib_mode);
    assert.equal(f.pen_tile_indices, f.dib_offset);
    assert.equal(f.mask_is_dest, f.dib_size);
    assert.equal(f.ADDRESS_BYTES, at >= HIGH ? 8 : 4);
    // cold: one fixture at this width, including scratch and both exact-match maps.
    return { raster, f, words, data, all, view, word: at / 4, room: (at + ROOM) / 4 };
}

/** @param {Side} side @param {Fields} fields @param {number} [base] */
function set({ f, words }, fields, base = 0){
    for (const [name, value] of Object.entries(fields))
    {
        assert.ok(Object.hasOwn(f, name), name);
        words[base + f[name]] = value;
    }
}

/** @param {Side} side @param {string} name @param {Fields} [args] */
function begin(side, name, args = {}){
    side.words.fill(0);
    set(side, { version: side.f.GDI_VERSION, operation: side.f[name], ...args });
    assert.ok(side.f[name], name);
}

/** @param {Side} side @param {string} name @param {number} offset @param {number} bytes */
function bind(side, name, offset, bytes){
    const at = side.data.byteOffset + offset;
    set(side, { [name + '_lo']: at >>> 0, [name + '_hi']: Math.floor(at / HIGH),
        [name + '_bytes']: bytes });
    if (name !== 'points' && name !== 'counts')
    {
        side.words[side.f[name + '_ready']] = 1;
    }
}

/** @param {Side} side @param {number} offset @param {number[]} values */
function put(side, offset, values){
    values.forEach((value, i)=>side.view.setUint32(offset + i * 4, value, true));
}

/** @param {Side} side */
function clip(side){
    const rects = PIECES.flatMap(p=>[p.left, p.top, p.right, p.bottom]);
    put(side, CLIP, [32, 1, PIECES.length, rects.length * 4, 0, 0, W, 10, ...rects]);
    bind(side, 'clip', CLIP, 32 + rects.length * 4);
}

/**
 * @param {Side} side @param {number} base @param {Surface} surface
 * @param {number} offset @param {number} [identity] @param {number[]} [masks]
 */
function bitmap(side, base, surface, offset, identity = 0, masks){
    const { f, all, data } = side;
    const source = base === f.src;
    const at = data.byteOffset + offset;
    const { width, height, pitch, bitCount, palette, topDown } = surface;
    set(side, { id: base, lo: at >>> 0, hi: Math.floor(at / HIGH), view: identity,
        columns: width, rows: height, pitch, bytes: pitch * height, ready: 1,
        bottom_up: Number(!topDown), format: surface.mono ? f.MONO_DDB : bitCount }, base);
    if (palette && !surface.mono)
    {
        const pos = base === f.mask_bitmap ? MASK + 512 : source ? COLORS : PAL;
        const table = data.byteOffset + pos;
        put(side, pos, palette);
        set(side, { entries: palette.length, palette_lo: table >>> 0,
            palette_hi: Math.floor(table / HIGH) }, base);
        if (base !== f.mask_bitmap)
        {
            const cache = source ? SECOND : CACHE;
            all.fill(0, cache, cache + f.MATCH_BYTES);
            set(side, { matches: (all.byteOffset + cache) / 4 }, base);
        }
    }
    if (masks)
    {
        set(side, { custom: 1, red: masks[0], green: masks[1], blue: masks[2] },
            source ? f.src_masks : f.dest_masks);
    }
}

/** @param {Side} side @param {number} status @param {number} [capacity] */
function refuse({ raster, word, room, all }, status, capacity = SIZE - ROOM){
    const before = all.slice();
    for (let i = 0; i < 2; i++)
    {
        assert.equal(raster.draw(word, room, capacity), status);
        assert.deepEqual(all, before);
    }
}

/** @param {Side} side @param {number} field @param {number} status @param {number} [bad] */
function withhold(side, field, status, bad = 0){
    const saved = side.words[field];
    side.words[field] = bad;
    refuse(side, status);
    side.words[field] = saved;
}

/**
 * @param {Side} side @param {number} answer @param {Uint8Array} expected
 * @param {string} label @param {Fields} [outputs]
 * @param {Fields} [source]
 */
function compare(side, answer, expected, label, outputs = {}, source = {}){
    const { all, data, raster, word, room, words, f } = side;
    const before = all.slice();
    const result = words.slice();
    for (const [name, value] of Object.entries(outputs))
    {
        result[f[name]] = value;
    }
    for (const [name, value] of Object.entries(source))
    {
        result[f.src + f[name]] = value;
    }
    const size = raster.roomBytes(word);
    assert.ok(size >= 0 && size <= SIZE - ROOM, label + ' room ' + size);
    assert.ok(raster.outputBytes(word) >= 0, label);
    assert.deepEqual(all, before);
    assert.equal(raster.draw(word, room, size), answer, label);
    assert.deepEqual(data, expected, label);
    assert.deepEqual(words, result, label);
    assert.deepEqual(all.subarray(ROOM + size), before.subarray(ROOM + size));
    const completed = all.slice();
    all.set(before);
    if (size)
    {
        refuse(side, f.NEED_ROOM, size - 1);
    }
    if (words[f.clip_ready])
    {
        withhold(side, f.clip_ready, f.NEED_CLIP);
    }
    if (words[f.logical_ready])
    {
        withhold(side, f.logical_ready, f.NEED_PALETTE);
    }
    if (words[f.info_ready])
    {
        withhold(side, f.info_ready, f.NEED_INFO);
    }
    if (words[f.result_ready])
    {
        withhold(side, f.result_ready, f.NEED_RESULT);
    }
    if (words[f.mask_bitmap + f.ready])
    {
        withhold(side, f.mask_bitmap + f.ready, f.NEED_MASK);
    }
    assert.equal(raster.draw(word, room, size), answer, label);
    assert.deepEqual(all, completed, label);
}

/** @param {Side} side @param {Pick} pick */
function seed(side, pick){
    for (let i = 0; i < 8600; i++)
    {
        side.data[i] = pick(256);
    }
}

/** @param {Side} side @param {Pick} pick */
function blits(side, pick){
    const { f, data } = side;
    const names = ['BIT_BLT', 'STRETCH_BLT', 'MASK_BLT', 'ALPHA_BLEND', 'TRANSPARENT_BLT'];
    for (let i = 0; i < 100; i++)
    {
        seed(side, pick);
        const op = names[i % names.length];
        const together = i % 3 === 0;
        const separate = i % 3 === 1;
        const shared = together || separate;
        const aligned = (i & 1) === 0;
        const out = aligned ? OUT + 3 : OUT;
        const offset = shared ? out + (i % 4 === 1 ? 1 : 0) : IN;
        const depth = shared ? 32 : [4, 16, 24, 32][pick(4)];
        const masks = depth === 16 ? [31, 0x7e0, 0xf800] : undefined;
        const palette = depth === 4 ? [0, 0xffffff, 0x42a4ba, 0x222222] : undefined;
        const pitch = aligned ? 64 : 63;
        const srcPitch = shared ? pitch : dibPitch(W, depth) + 3;
        const expected = data.slice();
        const dest = createSurface({ width: W, height: H, bytes: expected, offset: out,
            pitch, topDown: i % 4 < 2 });
        const src = createSurface({ width: W, height: H, bitCount: depth, pitch: srcPitch,
            bytes: together ? expected : expected.subarray(), offset, topDown: i % 7 < 4,
            palette, masks });
        const mask = createSurface({ width: 9, height: 8, bitCount: 1, pitch: 5,
            bytes: expected, offset: MASK, palette: [0x112233, 0x445566], topDown: false });
        const drawing = createGdiDrawing();
        const mode = 1 + pick(4);
        drawing.bind(1, dest, { stretchMode: mode });
        drawing.bind(2, src);
        drawing.bind(3, mask);
        drawing.setClipRegion(1, PIECES);
        const x = 1 + pick(3);
        const y = pick(4);
        const shrink = op === 'STRETCH_BLT' && i % 4 === 2;
        const w = shrink ? 1 : op === 'STRETCH_BLT' && i % 2 ? -7 : 10;
        const h = 7;
        const sw = op === 'STRETCH_BLT' && i % 4 === 1 ? -5 : 8;
        const sx = sw < 0 ? 6 : 0;
        const sh = 5;
        const rop = op === 'MASK_BLT' ? 0x66cc0020 : i % 2 ? SRCCOPY : 0x00660046;
        const blend = { constantAlpha: 145, perPixel: depth === 32 };
        begin(side, op, { x, y, width: w, height: h, src_x: sx, src_width: sw,
            src_height: sh, mode, rop, mask_x: -1, mask_y: 1, key: 0x222222,
            blend_function: 145 << 16 | Number(blend.perPixel) << 24 });
        bitmap(side, f.dest, dest, out, together ? 12 : 1);
        bitmap(side, f.src, src, offset, together ? 12 : 2, masks);
        if (op === 'MASK_BLT')
        {
            bitmap(side, f.mask_bitmap, mask, MASK);
            withhold(side, f.mask_bitmap + f.lo, f.BAD_RECORD, side.words[f.dest + f.lo]);
        }
        clip(side);
        expected.set(data.subarray(MASK + 512), MASK + 512);
        const answer = op === 'BIT_BLT' ? drawing.bitBlt(1, x, y, w, h, 2, sx, 0, rop)
            : op === 'MASK_BLT' ? drawing.maskBlt(1, x, y, w, h, 2, sx, 0, 3, -1, 1, rop)
                : op === 'STRETCH_BLT'
                    ? drawing.stretchBlt(1, x, y, w, h, 2, sx, 0, sw, sh, rop)
                    : op === 'ALPHA_BLEND'
                        ? drawing.alphaBlend(1, x, y, w, h, 2, sx, 0, sw, sh, blend)
                        : drawing.transparentBlt(1, x, y, w, h, 2, sx, 0, sw, sh, 0x222222);
        withhold(side, f.src + f.ready, f.NEED_SRC);
        withhold(side, f.dest + f.ready, f.NEED_DEST);
        withhold(side, f.dest + f.pitch, f.BAD_RECORD, W * 4 - 1);
        withhold(side, f.src + f.hi, f.BAD_RECORD, 0xffffffff);
        withhold(side, f.clip_lo, f.BAD_RECORD, side.words[f.dest + f.lo]);
        compare(side, Number(answer), expected, op + ' traversal ' + i);
    }
}

/** @param {Side} side @param {Pick} pick */
function glyphs(side, pick){
    const { f, data, view } = side;
    const rect = { left: 3, top: 1, right: 25, bottom: 9 };
    const text = 'abc';
    const dx = [3, -1];
    const textColor = 0x56b0e1;
    const bkColor = 0x1956a2;
    for (let n = 0; n < 32; n++)
    {
        seed(side, pick);
        const align = [0, 3, 7, 24, 9, 30][n % 6];
        const flags = (n & 3) * 2;
        const rop2 = n % 16 + 1;
        const bitCount = [1, 4, 8, 16, 24, 32][n % 6];
        const masks = bitCount === 16 ? [0xf, 0xf0, 0xf00] : undefined;
        const palette = bitCount <= 8 ? [0, 0xffffff, 0xb45571, 0x774466]
            .slice(0, 1 << bitCount) : undefined;
        const pitch = dibPitch(W, bitCount) + 1;
        const opaque = n % 3 === 0;
        begin(side, 'GLYPHS', { point_count: 3, ring_count: dx.length, inputs_ready: 1,
            text: textColor, background: bkColor, opaque: Number(opaque), rop2,
            text_align: align, text_flags: flags, has_rect: 1, cell_height: 7, ascent: 5,
            src_x: 1, src_y: 1, src_width: 12, src_height: 9, x: 5, y: 4,
            current_x: 4, current_y: 5 });
        set(side, { mapped_dc: 1, window_cx: 1, window_cy: 1, viewport_cx: 2,
            viewport_cy: 1, viewport_x: 1 }, f.dc);
        clip(side);
        bind(side, 'points', INFO, 3 * f.GLYPH_BYTES);
        bind(side, 'counts', LOG, dx.length * 4);
        put(side, LOG, dx);
        const ink = Array.from(text, (_, i)=>{
            const bytes = Uint8Array.from({ length: 20 }, ()=>[0, 1, 128, 254, 255][pick(5)]);
            const pos = IN + i * 64;
            const at = data.byteOffset + pos;
            for (let j = 0; j < 4; j++)
            {
                data.set(bytes.subarray(5 * j, 5 * j + 5), pos + j * 7);
            }
            put(side, INFO + i * f.GLYPH_BYTES,
                [at >>> 0, Math.floor(at / HIGH), 26, 1, 5, 4, 7, -1, 1, 4]);
            // cold: JS reference glyphs have tightly packed coverage.
            return { bytes, offset: 0, left: -1, top: 1, width: 5, height: 4, advance: 4 };
        });
        /** @type {import('../contract.js').TextMetrics} */
        const metrics = { cellHeight: 7, cellWidth: 4, ascent: 5,
            glyphs: (_, read, arg)=>ink.forEach(glyph=>read(glyph, arg)) };
        const expected = data.slice();
        const dest = createSurface({ width: W, height: H, bytes: expected, offset: OUT,
            pitch, bitCount, masks, palette, topDown: n % 3 === 1 });
        bitmap(side, f.dest, dest, OUT, 0, masks);
        expected.set(data.subarray(PAL), PAL);
        const update = (align & 1) !== 0;
        const width = textExtent(text, metrics, dx);
        for (const piece of PIECES)
        {
            const result = extTextOut(createPainter(dest, piece, rop2), {
                x: update ? 9 : 11, y: update ? 5 : 4, text, dx, metrics, rect, align, flags,
                textColor, bkColor, bkMode: opaque ? 2 : 1,
            });
            assert.equal(result.width, width);
            assert.ok(result.ok);
        }
        const end = INFO + 2 * f.GLYPH_BYTES;
        view.setUint32(end + 4 * f.coverage_ready, 0, true);
        refuse(side, f.NEED_GLYPH);
        view.setUint32(end + 4 * f.coverage_ready, 1, true);
        view.setUint32(end + 4 * f.coverage_bytes, 25, true);
        refuse(side, f.NEED_GLYPH);
        view.setUint32(end + 4 * f.coverage_bytes, 26, true);
        view.setUint32(end, (data.byteOffset + OUT) >>> 0, true);
        refuse(side, f.BAD_RECORD);
        view.setUint32(end, (data.byteOffset + IN + 128) >>> 0, true);
        withhold(side, f.inputs_ready, f.NEED_SRC);
        withhold(side, f.dest + f.ready, f.NEED_DEST);
        withhold(side, f.dc + f.window_cx, f.BAD_RECORD);
        if (palette)
        {
            const cache = new Uint32Array(side.all.buffer, side.all.byteOffset + CACHE, 1);
            cache[0] = 0xffffffff;
            refuse(side, f.BAD_RECORD);
            cache[0] = 0;
        }
        compare(side, 1, expected, 'glyph ' + n, { text_width: width,
            current_x: update ? 4 + width : 4 });
        set(side, { operation: f.TEXT_EXTENT, text_width: 0 });
        compare(side, 1, expected, 'extent ' + n, { text_width: width });
    }
}

/** @param {Side} side @param {Pick} pick */
function dibs(side, pick){
    const { f, data } = side;
    for (let i = 0; i < 56; i++)
    {
        seed(side, pick);
        const bitCount = [1, 4, 8, 16, 24, 32, 4, 8][i % 8];
        const rle = i % 8 >= 6;
        const compression = rle ? (bitCount === 4 ? 2 : 1) : bitCount === 16 ? 3 : 0;
        const masks = bitCount === 16 ? [31, 0x7e0, 0xf800] : undefined;
        const colors = bitCount <= 8 ? Array.from({ length: 1 << bitCount },
            ()=>pick(1 << 24)) : [];
        const width = 9;
        const height = rle || i % 3 === 0 ? 6 : -6;
        const length = rle ? 22 : dibPitch(width, bitCount) * 6;
        if (rle)
        {
            data.set([8, 0x63, 0, 0, 0, 2, 1, 1, 4, 0xa2, 0, 0,
                0, 3, 0x23, 0x61, 0, 0, 2, 0x12, 0, 1], IN);
        }
        const copy = i % 3 === 1;
        const srcWidth = i % 5 === 0 ? -6 : 6;
        const srcHeight = 4;
        const xSrc = srcWidth < 0 ? 7 : 1;
        const ySrc = 0;
        const destWidth = copy ? 6 : 10;
        const destHeight = copy ? 4 : 8;
        const mode = 1 + pick(4);
        const rop = copy || i % 2 ? SRCCOPY : 0x00660046;
        const header = { size: 40, width, height, planes: 1, bitCount, compression,
            sizeImage: length, xPelsPerMeter: 0, yPelsPerMeter: 0, clrUsed: 0 };
        begin(side, 'STRETCH_DIBITS', { x: 1, y: 1, width: destWidth, height: destHeight,
            src_x: xSrc, src_y: ySrc, src_width: srcWidth, src_height: srcHeight, rop,
            mode, dib_mode: compression, dib_red: masks?.[0] ?? 0, dib_green: masks?.[1] ?? 0,
            dib_blue: masks?.[2] ?? 0, dib_size: length });
        const at = data.byteOffset + IN;
        const table = data.byteOffset + COLORS;
        set(side, { id: 2, columns: width, rows: height, format: bitCount, bytes: length,
            ready: 1, lo: at >>> 0, hi: Math.floor(at / HIGH), palette_lo: table >>> 0,
            palette_hi: Math.floor(table / HIGH), entries: colors.length }, f.src);
        put(side, COLORS, colors);
        clip(side);
        const expected = data.slice();
        const dest = createSurface({ width: W, height: H, bytes: expected, offset: OUT,
            pitch: 65, topDown: i % 2 === 0 });
        bitmap(side, f.dest, dest, OUT);
        const image = { bits: expected.subarray(IN, IN + length), header, colors, masks };
        const answer = Math.max(...PIECES.map(piece=>stretchDIBits({ dest, clip: piece,
            image, xDest: 1, yDest: 1, destWidth, destHeight, xSrc, ySrc,
            srcWidth, srcHeight, mode, rop })));
        withhold(side, f.src + f.ready, f.NEED_SRC);
        withhold(side, f.src + f.bytes, f.NEED_SRC, rle ? length - 1
            : dibPitch(width, bitCount) * 5 + Math.ceil(width * bitCount / 8) - 1);
        withhold(side, f.dest + f.ready, f.NEED_DEST);
        compare(side, 1, expected, 'stretch DIB ' + i, { value: answer });
    }
}

/** Pictures of whole colours put on a 32-bit surface at any size and place, clipped and turned
 * about: rows of them have a way of their own. @param {Side} side @param {Pick} pick */
function pictureDibs(side, pick){
    const { f, data } = side;
    let drawn = 0;
    for (let i = 0; i < 400; i++)
    {
        seed(side, pick);
        const bitCount = i % 2 ? 24 : 32;
        const [width, rows] = [3 + pick(9), 2 + pick(6)];
        const height = pick(2) ? rows : -rows;
        const length = dibPitch(width, bitCount) * rows;
        const [srcWidth, srcHeight] = [1 + pick(width), 1 + pick(rows)];
        const [xSrc, ySrc] = [pick(width - srcWidth + 1), pick(rows - srcHeight + 1)];
        const turned = (/** @type {number} */ n)=>(pick(6) ? n : -n);
        const even = i % 3 === 0;
        const destWidth = turned(even ? srcWidth : 1 + pick(20));
        const destHeight = turned(even ? srcHeight : 1 + pick(16));
        const [xDest, yDest] = [pick(W + 8) - 4, pick(H + 8) - 4];
        const mode = pick(3) ? 3 : 1 + pick(4);
        const header = { size: 40, width, height, planes: 1, bitCount, compression: 0,
            sizeImage: length, xPelsPerMeter: 0, yPelsPerMeter: 0, clrUsed: 0 };
        begin(side, 'STRETCH_DIBITS', { x: xDest, y: yDest, width: destWidth, height: destHeight,
            src_x: xSrc, src_y: ySrc, src_width: srcWidth, src_height: srcHeight, rop: SRCCOPY,
            mode, dib_size: length });
        const at = data.byteOffset + IN;
        set(side, { id: 2, columns: width, rows: height, format: bitCount, bytes: length,
            ready: 1, lo: at >>> 0, hi: Math.floor(at / HIGH) }, f.src);
        clip(side);
        const expected = data.slice();
        const dest = createSurface({ width: W, height: H, bytes: expected, offset: OUT,
            pitch: 65, topDown: pick(2) === 0 });
        bitmap(side, f.dest, dest, OUT);
        const image = { bits: expected.subarray(IN, IN + length), header, colors: [] };
        const answer = Math.max(...PIECES.map(piece=>stretchDIBits({ dest, clip: piece, image,
            xDest, yDest, destWidth, destHeight, xSrc, ySrc, srcWidth, srcHeight, mode,
            rop: SRCCOPY })));
        if (expected.every((value, n)=>value === data[n]))
        {
            continue;
        }
        drawn++;
        compare(side, 1, expected, `picture ${i}: ${bitCount}, ${[xDest, yDest, destWidth,
            destHeight, xSrc, ySrc, srcWidth, srcHeight, mode, height]}`, { value: answer });
    }
    assert.ok(drawn > 200, `${drawn} pictures were in sight`);
}

/** @param {Side} side */
function aliasedStretch(side){
    const { f, data, raster, word } = side;
    const size = W * H * 4;
    put(side, OUT, Array.from({ length: W * H }, (_, i)=>i * 0x010101));
    const expected = data.slice();
    const dest = createSurface({ width: W, height: H, bytes: expected, offset: OUT });
    const header = { size: 40, width: W, height: -H, planes: 1, bitCount: 32,
        compression: 0, sizeImage: size, clrUsed: 0 };
    const image = { bits: expected.subarray(OUT, OUT + size), header, colors: [] };
    const answer = stretchDIBits({ dest, image, xDest: 1, yDest: 2, destWidth: W - 1,
        destHeight: H - 2, xSrc: 0, ySrc: 0, srcWidth: W - 1, srcHeight: H - 2,
        mode: 3, rop: SRCCOPY });
    assert.equal(answer, H - 2);
    begin(side, 'STRETCH_DIBITS', { x: 1, y: 2, width: W - 1, height: H - 2,
        src_width: W - 1, src_height: H - 2, mode: 3, rop: SRCCOPY, dib_size: size });
    bitmap(side, f.dest, dest, OUT);
    bitmap(side, f.src, dest, OUT);
    set(side, { rows: -H }, f.src);
    assert.equal(raster.roomBytes(word), size);
    withhold(side, f.src + f.ready, f.NEED_SRC);
    withhold(side, f.src + f.bytes, f.NEED_SRC, size - 1);
    withhold(side, f.src + f.lo, f.BAD_RECORD, (side.room * 4) >>> 0);
    compare(side, 1, expected, 'top-down overlapping StretchDIBits', { value: answer });
}

/** @param {Side} side @param {Pick} pick */
function pictures(side, pick){
    const { data, f } = side;
    const points = [{ x: 2, y: 1 }, { x: 14, y: 4 }, { x: 1, y: 8 }];
    const from = { x: 12, y: 1, width: -10, height: 7 };
    for (const op of ['PLG_BLT', 'DRAW_PICTURE'])
    {
        seed(side, pick);
        begin(side, op, { x: 1, y: -2, width: 12, height: 10, src_x: from.x, src_y: from.y,
            src_width: from.width, src_height: from.height, mask_x: 1, mask_y: -1 });
        clip(side);
        put(side, INFO, points.flatMap(p=>[p.x, p.y]));
        const expected = data.slice();
        const dest = createSurface({ width: W, height: H, bytes: expected, offset: OUT,
            pitch: 48, bitCount: 24 });
        const bgra = expected.subarray(IN, IN + W * H * 4);
        const src = createSurface({ width: W, height: H, bytes: bgra });
        bitmap(side, f.dest, dest, OUT);
        bitmap(side, f.src, src, IN);
        const drawing = createGdiDrawing();
        drawing.bind(1, dest);
        drawing.bind(2, src);
        drawing.setClipRegion(1, PIECES);
        if (op === 'PLG_BLT')
        {
            bind(side, 'info', INFO, 24);
            const mask = createSurface({ width: W, height: H, bytes: expected, offset: MASK,
                pitch: 4, bitCount: 1, palette: [0x8822, 0xdead] });
            drawing.bind(3, mask);
            bitmap(side, f.mask_bitmap, mask, MASK);
            expected.set(data.subarray(MASK + 512), MASK + 512);
            withhold(side, f.info_bytes, f.NEED_INFO, 23);
        }
        const ok = op === 'PLG_BLT'
            ? drawing.plgBlt(1, points, 2, from, 3, { x: 1, y: -1 })
            : drawing.drawPicture(1, 1, -2, { bgra, width: W, height: H }, 12, 10);
        withhold(side, f.src + f.ready, f.NEED_SRC);
        compare(side, Number(ok), expected, op);
    }
}

/** @param {Side} side @param {Pick} pick */
function patterns(side, pick){
    const { f, data } = side;
    const entries = [0x030405, 0x43f627, 0x12ab90];
    const palette = [0, 0x010101, 0x27f643, 0x27f643, 0x90ab12];
    const indices = [5, 1, 3, 0, 4, 17];
    put(side, LOG, entries);
    put(side, COLORS, indices);
    const pixels = Uint8Array.of(0x12, 0x3f, 0x04, 0x53);
    const pattern = { width: 3, height: 2, bitCount: 4, dib: true, pixels, indices };
    const colors = [0x10ff0003, 0x10ff000f, 0x10ff0010, 0x01000002, 0x01000400];
    for (const style of [0, 2, 3])
    {
        for (const color of colors)
        {
            seed(side, pick);
            const at = data.byteOffset + IN;
            const table = data.byteOffset + COLORS;
            data.set(pixels, IN);
            const word = (data.byteOffset + TILE) / 4;
            put(side, TILE, [7, at, Math.floor(at / HIGH), 4, 1, 3, 2, 2, 0, 4,
                table, Math.floor(table / HIGH), indices.length, 0, 0, 0]);
            const attributes = style === 3 ? { style, pattern } : { style, color, hatch: 4 };
            // cold: reference handles live only in this test fixture.
            const drawing = createGdiDrawing({ objects: {
                get: handle=>({ handle, type: handle === 2 ? 'palette' : 'brush', stock: false,
                    selectCount: 0, attributes: handle === 2 ? { entries } : attributes }),
            } });
            const bkColor = 0x10ff0001;
            begin(side, 'BIT_BLT', { width: W, height: H, brush: style, hatch: 4, opaque: 1,
                color: style === 3 ? word : color, background: bkColor, tile_indices: 1,
                origin_x: -3, origin_y: 4, logical_count: entries.length, rop: 0x00f00021 });
            bind(side, 'logical', LOG, entries.length * 4);
            clip(side);
            const expected = data.slice();
            const dest = createSurface({ width: W, height: H, pitch: 11, bytes: expected,
                bitCount: 4, offset: OUT, palette, topDown: false });
            drawing.bind(1, dest, { brush: 3, palette: 2, bkMode: 2, bkColor, rop2: 13 });
            drawing.setClipRegion(1, PIECES);
            drawing.setBrushOrgEx(1, -3, 4);
            bitmap(side, f.dest, dest, OUT);
            expected.set(data.subarray(PAL), PAL);
            if (style === 3)
            {
                set(side, { tile_bytes: f.TILE_BYTES, tile_ready: 1 });
                withhold(side, f.tile_ready, f.NEED_SRC);
                withhold(side, f.tile_bytes, f.NEED_SRC, f.TILE_BYTES - 1);
                withhold(side, f.color, f.BAD_RECORD, side.word);
                side.view.setUint32(TILE + 4 * f.ready, 0, true);
                refuse(side, f.NEED_SRC);
                side.view.setUint32(TILE + 4 * f.ready, 1, true);
            }
            const ok = drawing.patBlt(1, 0, 0, W, H, 0x00f00021);
            compare(side, Number(ok), expected, 'pattern ' + style + ' ' + color);
            for (const op of ['SET_PIXEL', 'GET_PIXEL', 'NEAREST_COLOR'])
            {
                set(side, { operation: f[op], rop2: 13, x: 4, y: 5, color, value: 0 });
                const value = op === 'SET_PIXEL' ? drawing.setPixel(1, 4, 5, color)
                    : op === 'GET_PIXEL' ? drawing.getPixel(1, 4, 5)
                        : drawing.nearestColor(1, color);
                compare(side, 1, expected, op, { value });
            }
        }
    }
}

/** @param {Side} side */
function palettes(side){
    const { data, f, words, view } = side;
    const { fns, bytes, dc, at, view: guest } = painted(W, H, JAVASCRIPT);
    const handle = fns.CreateHalftonePalette.handler([dc]);
    begin(side, 'HALFTONE_PALETTE');
    bind(side, 'logical', LOG, 1024);
    withhold(side, f.logical_bytes, f.NEED_PALETTE, 1023);
    const expected = data.slice();
    assert.equal(fns.GetPaletteEntries.handler([handle, 0, 256, LOG]), 256);
    expected.set(bytes.subarray(LOG, LOG + 1024), LOG);
    compare(side, 1, expected, 'halftone palette', { logical_count: 256 });
    for (const n of [4, 17, 0, 1025])
    {
        set(side, { operation: f.RESIZE_PALETTE, width: n });
        const count = words[f.logical_count];
        const answer = fns.ResizePalette.handler([handle, n]);
        const length = answer ? n : count;
        assert.equal(fns.GetPaletteEntries.handler([handle, 0, length, LOG]), length);
        expected.set(bytes.subarray(LOG, LOG + length * 4), LOG);
        compare(side, answer, expected, 'resize ' + n, { logical_count: length });
    }
    const count = words[f.logical_count];
    for (const op of ['SET_PALETTE', 'ANIMATE_PALETTE'])
    {
        const entries = op === 'SET_PALETTE'
            ? [0x01020304, 0xff1155, 0x01223344] : [0x1234, 0x4321, 0x55];
        put(side, INFO, entries);
        bind(side, 'info', INFO, 12);
        set(side, { operation: f[op], x: 14, width: 6 });
        bytes.set(data.subarray(INFO, INFO + 12), INFO);
        expected.set(data.subarray(INFO, INFO + 12), INFO);
        const api = op === 'SET_PALETTE' ? 'SetPaletteEntries' : 'AnimatePalette';
        const answer = fns[api].handler([handle, 14, 6, INFO]);
        fns.GetPaletteEntries.handler([handle, 0, count, LOG]);
        expected.set(bytes.subarray(LOG, LOG + count * 4), LOG);
        withhold(side, f.info_bytes, f.NEED_INFO, 11);
        compare(side, answer, expected, op);
    }
    const color = 0x1133;
    const value = fns.GetNearestPaletteIndex.handler([handle, color]);
    set(side, { operation: f.NEAREST_INDEX, color });
    compare(side, 1, expected, 'nearest', { value });
    set(side, { operation: f.GET_PALETTE, x: 0, width: 256 });
    bind(side, 'result', RESULT, 1024);
    const answer = fns.GetPaletteEntries.handler([handle, 0, 256, RESULT]);
    expected.set(bytes.subarray(RESULT, RESULT + answer * 4), RESULT);
    withhold(side, f.result_bytes, f.NEED_RESULT, 4 * answer - 1);
    compare(side, answer, expected, 'read palette');
    set(side, { operation: f.SYSTEM_PALETTE });
    const system = fns.GetSystemPaletteEntries.handler([dc, 0, 256, RESULT]);
    expected.set(bytes.subarray(RESULT, RESULT + 1024), RESULT);
    compare(side, system, expected, 'system palette');
    set(side, { operation: f.REALIZE_PALETTE });
    compare(side, fns.RealizePalette.handler([dc]), expected, 'realize');

    fns.SelectPalette.handler([dc, handle, 0]);
    for (const usage of [0, 1, 2])
    {
        begin(side, 'PARSE_DIB', { usage, logical_count: count });
        put(side, INFO, [40, W, -H, 0x40001, 0, 0, 0, 0, 5, 0]);
        for (let i = 0; i < 5; i++)
        {
            if (usage === 1)
            {
                view.setUint16(INFO + 40 + i * 2, 14 + i, true);
            }
            else
            {
                view.setUint32(INFO + 40 + i * 4, 0xbe123450 + i, true);
            }
        }
        const size = [60, 50, 40][usage];
        bind(side, 'info', INFO, size);
        bind(side, 'logical', LOG, count * 4);
        bind(side, 'result', RESULT, 64);
        bytes.set(data.subarray(INFO, INFO + size), INFO);
        const actual = data.slice();
        const n = usage === 2 ? 16 : 5;
        bytes.fill(0, IN, IN + dibPitch(W, 4) * H);
        for (let i = 0; i < n; i++)
        {
            bytes[IN] = i << 4;
            assert.equal(fns.StretchDIBits.handler([dc, 0, 0, 1, 1, 0, 0, 1, 1,
                IN, INFO, usage, SRCCOPY]), 1);
            const rgb = guest.getUint32(at, true);
            new DataView(actual.buffer).setUint32(RESULT + i * 4, rgb, true);
        }
        withhold(side, f.info_bytes, f.NEED_INFO, size - 1);
        withhold(side, f.result_bytes, f.NEED_RESULT, 4 * n - 1);
        compare(side, 1, actual, 'palette usage ' + usage, {},
            { columns: W, rows: -H, format: 4, entries: n });
    }
}

/** @param {Side} side */
function tables(side){
    const { data, f, view } = side;
    const { fns, dc, bytes, errors } = painted(W, H, JAVASCRIPT);
    const entries = [0x102030, 0x412601, 0xabc876];
    put(side, INFO, [0x30300, ...entries]);
    bytes.set(data.subarray(INFO, INFO + 16), INFO);
    const palette = fns.CreatePalette.handler([INFO]);
    begin(side, 'LOAD_PALETTE');
    bind(side, 'info', INFO, 16);
    bind(side, 'logical', LOG, 12);
    const loaded = data.slice();
    const count = fns.GetPaletteEntries.handler([palette, 0, 3, LOG]);
    loaded.set(bytes.subarray(LOG, LOG + 12), LOG);
    withhold(side, f.info_bytes, f.NEED_INFO, 15);
    withhold(side, f.logical_bytes, f.NEED_PALETTE, 11);
    withhold(side, f.logical_lo, f.BAD_RECORD, side.words[f.info_lo]);
    compare(side, Number(palette !== 0), loaded, 'LOGPALETTE',
        { logical_count: count, value: 0x300 });
    fns.SelectPalette.handler([dc, palette, 0]);
    put(side, INFO, [40, W, -H, 0x40001, 0, 0, 0, 0, 3, 0, 0x00010005, 0]);
    bytes.set(data.subarray(INFO, INFO + 46), INFO);
    const section = fns.CreateDIBSection.handler([dc, INFO, 1, 0x80, 0, 0]);
    assert.ok(section);
    fns.SelectObject.handler([dc, section]);
    begin(side, 'SECTION_TABLE', { logical_count: 3, usage: 1 });
    bind(side, 'info', INFO, 46);
    bind(side, 'logical', LOG, 12);
    bind(side, 'result', PAL, 70);
    const expected = data.slice();
    assert.equal(fns.GetDIBColorTable.handler([dc, 0, 16, RESULT]), 16);
    expected.set(bytes.subarray(RESULT, RESULT + 64), PAL);
    expected.set([2, 0, 1, 0, 0, 0], PAL + 64);
    withhold(side, f.result_bytes, f.NEED_RESULT, 69);
    compare(side, 1, expected, 'section links', { value: 3 },
        { columns: W, rows: -H, format: 4, entries: 16 });
    const colors = Array.from({ length: 16 }, (_, i)=>view.getUint32(PAL + i * 4, true));
    const dest = createSurface({ width: W, height: H, palette: colors, bitCount: 4 });
    begin(side, 'REFRESH_TABLE', { width: 3, logical_count: 3 });
    bitmap(side, f.dest, dest, OUT);
    bind(side, 'logical', LOG, 12);
    bind(side, 'info', PAL + 64, 6);
    put(side, LOG, [0x070809, 0x110023, 0xaaff04]);
    expected.set(data.subarray(LOG, LOG + 12), LOG);
    bytes.set(data.subarray(LOG, LOG + 12), LOG);
    assert.equal(fns.SetPaletteEntries.handler([palette, 0, 3, LOG]), 3);
    const changed = fns.GetDIBColorTable.handler([dc, 0, 3, RESULT]);
    expected.set(bytes.subarray(RESULT, RESULT + 12), PAL);
    withhold(side, f.info_bytes, f.NEED_INFO, 5);
    compare(side, changed, expected, 'linked palette changes');
    begin(side, 'SET_TABLE', { x: 14, width: 5 });
    bitmap(side, f.dest, createSurface({ width: W, height: H, bitCount: 4,
        palette: colors.map((_, i)=>view.getUint32(PAL + i * 4, true)) }), OUT);
    put(side, INFO, [0xff112233, 0x556677]);
    bind(side, 'info', INFO, 8);
    expected.set(data.subarray(INFO, INFO + 8), INFO);
    bytes.set(data.subarray(INFO, INFO + 8), INFO);
    const written = fns.SetDIBColorTable.handler([dc, 14, 5, INFO]);
    const read = fns.GetDIBColorTable.handler([dc, 0, 18, RESULT]);
    expected.set(bytes.subarray(RESULT, RESULT + 64), PAL);
    withhold(side, f.info_bytes, f.NEED_INFO, 7);
    compare(side, written, expected, 'clipped table writes');
    set(side, { operation: f.GET_TABLE, x: 0, width: 18 });
    bind(side, 'result', RESULT, 64);
    expected.set(bytes.subarray(RESULT, RESULT + 64), RESULT);
    withhold(side, f.result_bytes, f.NEED_RESULT, 63);
    compare(side, read, expected, 'table read');
    begin(side, 'PARSE_DIB');
    put(side, INFO, [12, W | H << 16, 0x10001]);
    data.set([1, 2, 3, 0x91, 0x80, 0xa2], INFO + 12);
    bind(side, 'info', INFO, 18);
    bind(side, 'result', RESULT, 8);
    bytes.set(data.subarray(INFO, INFO + 18), INFO);
    const core = fns.CreateDIBSection.handler([dc, INFO, 0, 0x80, 0, 0]);
    assert.ok(core);
    fns.SelectObject.handler([dc, core]);
    assert.equal(fns.GetDIBColorTable.handler([dc, 0, 2, RESULT]), 2);
    const triples = data.slice();
    triples.set(bytes.subarray(RESULT, RESULT + 8), RESULT);
    withhold(side, f.info_bytes, f.NEED_INFO, 17);
    compare(side, 1, triples, 'CORE triples', {},
        { columns: W, rows: H, format: 1, entries: 2 });
    begin(side, 'PARSE_DIB');
    put(side, INFO, [40, W, -H, 0x40001, 2, 2, 0, 0, 0, 0]);
    bind(side, 'info', INFO, 40);
    bytes.set(data.subarray(INFO, INFO + 40), INFO);
    const bad = fns.StretchDIBits.handler([dc, 0, 0, W, H, 0, 0, W, H, IN, INFO, 0, SRCCOPY]);
    assert.equal(errors.at(-1), 87);
    compare(side, bad, data.slice(), 'top-down RLE', { last_error: 87 });
}

/** @param {Side} side @param {Pick} pick */
function lines(side, pick){
    for (let i = 0; i < 32; i++)
    {
        const x = pick(90) - 45;
        const y = pick(80) - 40;
        const endX = i ? pick(90) - 45 : x;
        const endY = i ? pick(80) - 40 : y;
        begin(side, 'LINE_DDA', { x, y, end_x: endX, end_y: endY });
        const expected = side.data.slice();
        const view = new DataView(expected.buffer);
        let next = RESULT;
        for (const p of lineDdaPoints(x, y, endX, endY))
        {
            view.setInt32(next, p.x, true);
            view.setInt32(next + 4, p.y, true);
            next += 8;
        }
        assert.equal(side.raster.outputBytes(side.word), next - RESULT);
        if (next > RESULT)
        {
            bind(side, 'result', RESULT, next - RESULT);
            withhold(side, side.f.result_bytes, side.f.NEED_RESULT, next - RESULT - 1);
        }
        compare(side, 1, expected, 'LineDDA ' + i);
    }
}

/** @param {Side} side */
function longStroke(side){
    const { f, data } = side;
    const { fns, dc, at, bytes } = painted(W, H, JAVASCRIPT);
    const pen = 0x2255ce;
    fns.SelectObject.handler([dc, fns.CreatePen.handler([0, 1, pen])]);
    // Clip the 45-degree reference line to its visible start. The JS loop
    // would otherwise visit over four billion invisible pixels.
    fns.MoveToEx.handler([dc, 0, 0, 0]);
    const answer = fns.LineTo.handler([dc, 8, 8]);
    assert.equal(answer, 1);
    const start = -0x3fffffff;
    begin(side, 'LINE_TO', { x: 2, y: 2, current_x: start, current_y: start,
        pen_color: pen, pen_width: 1, cosmetic: 1, rop2: 13 });
    bitmap(side, f.dest, createSurface({ width: W, height: H }), OUT);
    set(side, { mapped_dc: 1, window_cx: 1, window_cy: 1, viewport_cx: 4,
        viewport_cy: 4 }, f.dc);
    data.fill(0, OUT, OUT + W * H * 4);
    const expected = data.slice();
    expected.set(bytes.subarray(at, at + W * H * 4), OUT);
    withhold(side, f.dc + f.viewport_cx, f.UNSUPPORTED, 1 << 24);
    const end = start + (8 - start * 4);
    compare(side, answer, expected, 'mapped long diagonal', { current_x: end, current_y: end });
}

/** @param {Side} side */
function narrowFlood(side){
    const { f, data, raster, word } = side;
    const color = 0x72a1cc;
    for (const width of [1, 0])
    {
        const { fns, dc, at, bytes } = painted(W, H, JAVASCRIPT);
        fns.SelectObject.handler([dc, fns.CreateSolidBrush.handler([color])]);
        fns.IntersectClipRect.handler([dc, 3, 2, 3 + width, 9]);
        const answer = fns.ExtFloodFill.handler([dc, 3, 4, 0, 1]);
        assert.equal(answer, width);
        begin(side, 'FLOOD_FILL', { x: 3, y: 4, color, rop2: 13, mode: 1,
            clipped: 1, left: 3, top: 2, right: 3 + width, bottom: 9 });
        bitmap(side, f.dest, createSurface({ width: W, height: H }), OUT);
        data.fill(0, OUT, OUT + W * H * 4);
        const expected = data.slice();
        expected.set(bytes.subarray(at, at + W * H * 4), OUT);
        assert.equal(raster.roomBytes(word), 9 * width * 7 + 4);
        withhold(side, f.dest + f.ready, f.NEED_DEST);
        compare(side, answer, expected, 'flood width ' + width);
    }
}

/** @param {Side} side */
function textEdges(side){
    const { f, data } = side;
    const pitch = 4 * W + 5;
    const background = 0x1956a2;
    const far = 0x40000000;
    // Viewport, layout, flags, logical RECT, then expected visible device bounds.
    for (const [cx, cy, rtl, flags, l, t, r, b, x0, y0, x1, y1, x = 0] of [
        [2, 1, 0, 2, 0, 1, far, 4, 0, 1, W, 4],
        [1, 2, 0, 2, 1, 0, 5, far, 1, 0, 5, H],
        [-2, 1, 0, 2, -far, 1, -1, 4, 2, 1, W, 4],
        [1, -2, 0, 2, 1, -far, 5, -1, 1, 2, 5, H],
        [2, 1, 1, 2, 1, 1, far + W, 4, 0, 1, W - 2, 4],
        [2, 1, 0, 4, -far - 1, 1, 4, 4, 0, 1, 8, 4],
        [2, 1, 0, 4, -far - 1, 1, far, 4, 0, 1, 10, 4, -2 * far],
        [1, 2, 0, 4, 2, -far - 1, 7, 2, 2, 0, 7, 4],
        [2, 1, 0, 6, 0, 0, far, 4, 2, 2, W - 2, 4],
        [2, 1, 0, 6, far, 2, far + 10, 4, 0, 0, 0, 0],
    ])
    {
        const { fns, dc, at, bytes, view, pixel } = painted(W, H, JAVASCRIPT);
        if (flags === 6)
        {
            fns.IntersectClipRect.handler([dc, 2, 2, W - 2, H - 2]);
        }
        fns.SetMapMode.handler([dc, 8]);
        fns.SetWindowExtEx.handler([dc, 1, 1, 0]);
        fns.SetViewportExtEx.handler([dc, cx, cy, 0]);
        fns.SetLayout.handler([dc, rtl]);
        fns.SetBkColor.handler([dc, background]);
        fns.SetBkMode.handler([dc, 2]);
        [l, t, r, b].forEach((value, i)=>view.setInt32(INFO + 4 * i, value, true));
        // A space with an explicit advance paints only its clipped opaque cell.
        const count = Number(flags === 4);
        bytes[IN] = 32;
        view.setInt32(LOG, 10, true);
        const answer = fns.ExtTextOutA.handler([dc, x, 0, flags, INFO, count ? IN : 0,
            count, count ? LOG : 0]);
        assert.equal(answer, 1);
        begin(side, 'GLYPHS', { x, rop2: 13, background, opaque: 1, has_rect: 1,
            src_x: l, src_y: t, src_width: r, src_height: b, text_flags: flags,
            inputs_ready: 1, point_count: count });
        set(side, { mapped_dc: 1, window_cx: 1, window_cy: 1,
            viewport_cx: cx, viewport_cy: cy, rtl }, f.dc);
        if (flags === 6)
        {
            const box = [2, 2, W - 2, H - 2];
            put(side, CLIP, [32, 1, 1, 16, ...box, ...box]);
            bind(side, 'clip', CLIP, 48);
        }
        if (count)
        {
            assert.equal(fns.GetTextMetricsA.handler([dc, RESULT]), 1);
            set(side, { cell_height: view.getInt32(RESULT, true) });
            put(side, INFO, [0, 0, 0, 0, 0, 0, 0, 0, 0, 10]);
            bind(side, 'points', INFO, f.GLYPH_BYTES);
        }
        data.fill(0x71, OUT, OUT + pitch * H);
        bitmap(side, f.dest, createSurface({ width: W, height: H, pitch }), OUT);
        for (let y = 0; y < H; y++)
        {
            data.fill(0, OUT + pitch * y, OUT + pitch * y + W * 4);
        }
        const expected = data.slice();
        for (let y = 0; y < H; y++)
        {
            const row = at + y * W * 4;
            expected.set(bytes.subarray(row, row + W * 4), OUT + y * pitch);
            for (let col = 0; col < W; col++)
            {
                assert.equal(pixel(col, y) !== 0, col >= x0 && col < x1 && y >= y0 && y < y1);
            }
        }
        withhold(side, f.dest + f.ready, f.NEED_DEST);
        const label = 'ExtTextOutA ' + [cx, cy, rtl, flags, l, t, r, b, x].join(',');
        compare(side, answer, expected, label, { text_width: count * 10 });
    }
}

/** @param {Side} side */
function mapped(side){
    const { f, data, words, raster, word, room } = side;
    const { fns, dc, at, bytes, view, errors } = painted(W, H, JAVASCRIPT);
    const mapping = { mapped_dc: 1, window_cx: 1, window_cy: 1, viewport_cx: 2,
        viewport_cy: 2, viewport_x: 1, viewport_y: -1 };
    fns.SetMapMode.handler([dc, 8]);
    fns.SetWindowExtEx.handler([dc, 1, 1, 0]);
    fns.SetViewportExtEx.handler([dc, 2, 2, 0]);
    fns.SetViewportOrgEx.handler([dc, 1, -1, 0]);
    const pen = 0x2255ce;
    const brush = 0xb7531f;
    fns.SelectObject.handler([dc, fns.CreatePen.handler([0, 1, pen])]);
    const handle = fns.CreateSolidBrush.handler([brush]);
    fns.SelectObject.handler([dc, handle]);
    data.fill(0, OUT, OUT + W * H * 4);
    const dest = createSurface({ width: W, height: H });
    /** @param {string} op @param {Fields} args */
    const command = (op, args)=>{
        begin(side, op, args);
        bitmap(side, f.dest, dest, OUT);
        set(side, mapping, f.dc);
    };
    /** @param {number} answer @param {string} label @param {Fields} [outputs] */
    const pixels = (answer, label, outputs = {})=>{
        const expected = data.slice();
        expected.set(bytes.subarray(at, at + W * H * 4), OUT);
        compare(side, answer, expected, label, outputs);
    };
    command('RECTANGLE', { x: 1, y: 1, end_x: 6, end_y: 5, pen_width: 1,
        pen_color: pen, color: brush, rop2: 13 });
    pixels(fns.Rectangle.handler([dc, 1, 1, 6, 5]), 'scaled nib');
    fns.MoveToEx.handler([dc, 2, 2, 0]);
    command('LINE_TO', { x: 6, y: 4, pen_color: pen, pen_width: 1, rop2: 13,
        current_x: 2, current_y: 2 });
    const moved = fns.LineTo.handler([dc, 6, 4]);
    fns.GetCurrentPositionEx.handler([dc, LOG]);
    pixels(moved, 'mapped line', { current_x: view.getInt32(LOG, true),
        current_y: view.getInt32(LOG + 4, true) });
    const mesh = [0, 1, 2];
    put(side, INFO, [0, 0, 0x2020ffff, 0xbbbb7777, 7, 1, 0xffff1111, 0x33333333,
        3, 6, 0x12344321, 0xff00ff00]);
    put(side, LOG, mesh);
    bytes.set(data.subarray(INFO, INFO + 48), INFO);
    bytes.set(data.subarray(LOG, LOG + 12), LOG);
    command('GRADIENT_FILL', { inputs_ready: 1, mode: 2, point_count: 3, ring_count: 1 });
    bind(side, 'points', INFO, 48);
    bind(side, 'counts', LOG, 12);
    withhold(side, f.points_bytes, f.NEED_SRC, 47);
    pixels(fns.GdiGradientFill.handler([dc, INFO, 3, LOG, 1, 2]), 'mapped gradient');
    command('FLOOD_FILL', { x: 1, y: 2, flood_color: 0x554433, color: brush, rop2: 13 });
    assert.equal(raster.roomBytes(word), 9 * W * H + 4);
    pixels(fns.ExtFloodFill.handler([dc, 1, 2, 0x554433, 0]), 'mapped flood');
    const region = fns.CreateRectRgn.handler([1, 1, 6, 5]);
    put(side, CLIP, [32, 1, 1, 16, 1, 1, 6, 5, 1, 1, 6, 5]);
    for (const op of ['INVERT_RGN', 'FRAME_RGN', 'FILL_RGN'])
    {
        command(op, { width: 1, height: 1, color: brush, rop2: 13 });
        bind(side, 'area', CLIP, 48);
        const answer = op === 'INVERT_RGN' ? fns.InvertRgn.handler([dc, region])
            : op === 'FRAME_RGN' ? fns.FrameRgn.handler([dc, region, handle, 1, 1])
                : fns.FillRgn.handler([dc, region, handle]);
        pixels(answer, 'mapped ' + op);
    }
    command('ALPHA_BLEND', { width: 4, height: 2, src_width: 2, src_height: 2,
        blend_function: 0x01ff0000, same_dc: 1 });
    words.copyWithin(f.src, f.dest, f.dest + f.SURFACE_WORDS);
    set(side, mapping, f.source_dc);
    const alpha = fns.GdiAlphaBlend.handler([dc, 0, 0, 4, 2, dc, 0, 0, 2, 2, 0x01ff0000]);
    assert.equal(alpha, 0);
    assert.equal(errors.at(-1), 87);
    pixels(alpha, 'blend argument refusal', { last_error: 87 });

    /** @param {string} name @param {Fields} [args] */
    const path = (name, args = {})=>{
        command(name, args);
        bind(side, 'path', PATH, 1024);
    };
    /** @param {number} answer */
    const send = answer=>{
        withhold(side, f.path_ready, f.NEED_PATH);
        assert.equal(raster.draw(word, room, SIZE - ROOM), answer);
    };
    path('INIT_PATH');
    send(1);
    path('BEGIN_PATH');
    send(fns.BeginPath.handler([dc]));
    path('MOVE_TO', { x: 1, y: 2 });
    send(fns.MoveToEx.handler([dc, 1, 2, 0]));
    path('LINE_TO', { x: 4, y: 5 });
    withhold(side, f.path_bytes, f.NEED_PATH, f.PATH_BYTES + 2 * f.NODE_BYTES - 1);
    send(fns.LineTo.handler([dc, 4, 5]));
    path('RECTANGLE', { x: 1, y: 1, end_x: 5, end_y: 4 });
    send(fns.Rectangle.handler([dc, 1, 1, 5, 4]));
    path('END_PATH');
    send(fns.EndPath.handler([dc]));
    const count = Number(fns.GetPath.handler([dc, 0, 0, 0]));
    assert.equal(count, 6);
    path('GET_PATH', { point_count: count, inputs_ready: 1 });
    bind(side, 'points', INFO, count * 8);
    bind(side, 'counts', LOG, count);
    assert.equal(side.view.getInt32(PATH + f.PATH_BYTES, true), 3);
    const expected = data.slice();
    const length = fns.GetPath.handler([dc, INFO, LOG, count]);
    expected.set(bytes.subarray(INFO, INFO + count * 8), INFO);
    expected.set(bytes.subarray(LOG, LOG + count), LOG);
    withhold(side, f.counts_bytes, f.NEED_DEST, count - 1);
    compare(side, length, expected, 'GetPath inverse');
    fns.IntersectClipRect.handler([dc, 1, 1, 6, 5]);
    put(side, CLIP, [32, 1, 1, 16, 3, 1, 13, 9, 3, 1, 13, 9]);
    command('CLIP_BOX', {});
    bind(side, 'area', CLIP, 48);
    bind(side, 'result', RESULT, 16);
    const box = fns.GetClipBox.handler([dc, RESULT]);
    const bounds = data.slice();
    bounds.set(bytes.subarray(RESULT, RESULT + 16), RESULT);
    compare(side, box, bounds, 'logical clip bounds');
    for (const x of [0, 1, 5, 6])
    {
        set(side, { operation: f.PT_VISIBLE, x, y: 2 });
        compare(side, fns.PtVisible.handler([dc, x, 2]), bounds, 'point in effective clip');
        set(side, { operation: f.RECT_VISIBLE, end_x: x + 1, end_y: 4 });
        [x, 2, x + 1, 4].forEach((v, i)=>view.setInt32(INFO + 4 * i, v, true));
        compare(side, fns.RectVisible.handler([dc, INFO]), bounds, 'rect in effective clip');
    }
    const outside = -0x7fffffff;
    set(side, { operation: f.PT_VISIBLE, x: outside, y: 2 });
    const point = fns.PtVisible.handler([dc, outside, 2]);
    assert.equal(point, 0);
    compare(side, point, bounds, 'point must not wrap into the clip');
    const right = 0x40000000;
    set(side, { operation: f.RECT_VISIBLE, x: 0, end_x: right, end_y: 4 });
    [0, 2, right, 4].forEach((v, i)=>view.setInt32(INFO + 4 * i, v, true));
    const visible = fns.RectVisible.handler([dc, INFO]);
    assert.equal(visible, 1);
    compare(side, visible, bounds, 'rect beyond signed device coordinates');
}

/** @param {Side} side @param {Pick} pick */
function exchange(side, pick){
    const { data, f } = side;
    const { fns, bitmap: handle, at, dc, bytes } = painted(W, H, JAVASCRIPT);
    const size = W * H * 4;
    for (const bitCount of [1, 4, 8, 16, 24, 32])
    {
        for (const height of [-H, H + 2])
        {
            seed(side, pick);
            const first = 1;
            const count = H - 1;
            const compression = bitCount === 16 ? 3 : 0;
            const info = compression ? 52 : 40 + (bitCount <= 8 ? 4 << bitCount : 0);
            const length = count * dibPitch(W, bitCount);
            put(side, INFO, [40, W, height, 1 | bitCount << 16, compression,
                0x7acc, 0x91, 0x19, 3, 0]);
            const overlap = height < 0;
            const offset = overlap ? OUT : IN;
            const output = overlap ? at : IN;
            bytes.set(data.subarray(INFO, INFO + info), INFO);
            bytes.set(data.subarray(OUT, OUT + size), at);
            bytes.set(data.subarray(IN, IN + length), IN);
            const expected = data.slice();
            const answer = fns.GetDIBits.handler([dc, handle, first, count, output, INFO, 0]);
            assert.ok(answer > 0);
            expected.set(bytes.subarray(INFO, INFO + info), INFO);
            expected.set(bytes.subarray(output, output + length), offset);
            begin(side, 'GET_DIBITS', { y: first, height: count });
            bind(side, 'info', INFO, info);
            const address = data.byteOffset + offset;
            const source = createSurface({ width: W, height: H });
            bitmap(side, f.src, source, OUT);
            set(side, { id: 5, lo: address >>> 0, hi: Math.floor(address / HIGH),
                bytes: length, ready: 1 }, f.dest);
            withhold(side, f.info_bytes, f.NEED_INFO, info - 1);
            withhold(side, f.dest + f.bytes, f.NEED_DEST, length - 1);
            withhold(side, f.src + f.ready, f.NEED_SRC);
            compare(side, answer, expected, 'GetDIBits ' + bitCount + ' ' + height);

            const mask = compression ? [0xf800, 0x7e0, 31] : [0, 0, 0];
            const entries = bitCount <= 8 ? 1 << bitCount : 0;
            const table = data.byteOffset + INFO + 40;
            begin(side, 'SET_DIBITS', { scan_lines: count, start_scan: first, compression,
                red_mask: mask[0], green_mask: mask[1], blue_mask: mask[2] });
            bitmap(side, f.dest, source, OUT);
            set(side, { id: 3, lo: address >>> 0, hi: Math.floor(address / HIGH),
                bytes: length, columns: W, rows: height, format: bitCount, ready: 1,
                entries, palette_lo: table >>> 0, palette_hi: Math.floor(table / HIGH) }, f.src);
            const given = fns.SetDIBits.handler([dc, handle, first, count, output, INFO, 0]);
            assert.equal(given, count);
            expected.set(bytes.subarray(at, at + size), OUT);
            withhold(side, f.src + f.ready, f.NEED_SRC);
            compare(side, given, expected, 'SetDIBits ' + bitCount + ' ' + height);
            const header = { size: 40, width: W, height, planes: 1, bitCount,
                compression, sizeImage: length, clrUsed: 0 };
            const colors = Array.from({ length: entries },
                (_, i)=>side.view.getUint32(INFO + 40 + i * 4, true));
            const image = { bits: data.slice(offset, offset + length), header, colors,
                masks: mask, startScan: first, scanLines: count };
            const snapshot = createSurface({ width: W, height: H,
                bytes: data.slice(OUT, OUT + size) });
            const encoded = encodeDib(snapshot, image);
            begin(side, 'ENCODE_DIB', { scan_lines: count, start_scan: first, compression,
                red_mask: mask[0], green_mask: mask[1], blue_mask: mask[2] });
            bitmap(side, f.src, source, OUT);
            set(side, { id: 3, lo: address >>> 0, hi: Math.floor(address / HIGH),
                bytes: length, columns: W, rows: height, format: bitCount, ready: 1,
                entries, palette_lo: table >>> 0, palette_hi: Math.floor(table / HIGH) }, f.dest);
            clip(side);
            const clipped = data.slice();
            const pitch = dibPitch(W, bitCount);
            for (let i = 0; i < count; i++)
            {
                const y = height < 0 ? first + i : height - 1 - first - i;
                for (const piece of PIECES)
                {
                    if (y < piece.top || y >= piece.bottom)
                    {
                        continue;
                    }
                    for (let bit = piece.left * bitCount; bit < piece.right * bitCount; bit++)
                    {
                        const index = i * pitch + (bit >>> 3);
                        const keep = 128 >>> (bit & 7);
                        const byte = clipped[offset + index];
                        clipped[offset + index] = (byte & ~keep) | (image.bits[index] & keep);
                    }
                }
            }
            withhold(side, f.dest + f.ready, f.NEED_DEST);
            compare(side, encoded, clipped, 'clipped export ' + bitCount + ' ' + height);
        }
    }
}

/** @param {number} value */
function floatWord(value){
    return new Uint32Array(Float32Array.of(value).buffer)[0];
}

/** @param {Side} side @param {Pick} pick */
function reflectedBlits(side, pick){
    const { data, f } = side;
    const { fns, dc, at, section, bytes, errors } = painted(8, 1, JAVASCRIPT);
    const mask = section(8, 1, { bitCount: 1 });
    const color = 0xffffff;
    fns.SelectObject.handler([dc, fns.CreateSolidBrush.handler([color])]);
    fns.SetMapMode.handler([dc, 8]);
    fns.SetWindowExtEx.handler([dc, 1, 1, 0]);
    fns.SetViewportExtEx.handler([dc, -1, 1, 0]);
    fns.SetViewportOrgEx.handler([dc, 8, 0, 0]);
    const rop = 0x00f00021;
    const dest = createSurface({ width: 8, height: 1 });
    const bits = createSurface({ width: 8, height: 1, bitCount: 1, palette: [0, color] });
    for (const kind of ['BIT_BLT', 'MASK_BLT', 'null mask', 'PAT_BLT', 'legacy'])
    {
        const pat = kind === 'PAT_BLT' || kind === 'legacy';
        const live = kind === 'MASK_BLT';
        const op = kind === 'legacy' ? 'BIT_BLT' : kind === 'null mask' ? 'MASK_BLT' : kind;
        for (const width of [3, -3, 0])
        {
            seed(side, pick);
            bytes.set(data.subarray(OUT, OUT + 32), at);
            bytes.set(data.subarray(MASK, MASK + 4), mask.at);
            const x = width < 0 ? 5 : 1;
            begin(side, op, { x, width, height: 1, color, rop, last_error: 91 });
            if (kind === 'legacy')
            {
                set(side, { version: f.GDI_V1_VERSION });
            }
            bitmap(side, f.dest, dest, OUT);
            if (live)
            {
                bitmap(side, f.mask_bitmap, bits, MASK);
            }
            set(side, { mapped_dc: 1, window_cx: 1, window_cy: 1, viewport_cx: -1,
                viewport_cy: 1, viewport_x: 8 }, f.dc);
            const args = [dc, x, 0, width, 1];
            errors.length = 0;
            const answer = pat ? fns.PatBlt.handler([...args, rop])
                : op === 'BIT_BLT' ? fns.BitBlt.handler([...args, 0, 0, 0, rop])
                    : fns.MaskBlt.handler([...args, 0, 0, 0, live ? mask.bitmap : 0, 0, 0, rop]);
            assert.equal(answer, Number(pat || width <= 0));
            const expected = data.slice();
            expected.set(bytes.subarray(at, at + 32), OUT);
            compare(side, answer, expected, kind + ' reflected ' + width,
                { last_error: errors.at(-1) ?? 91 });
        }
    }
}

/** @param {Side} side @param {Pick} pick */
function blendEdges(side, pick){
    const { data, f } = side;
    const { dc, section, fns, at, bytes, errors } = painted(4, 1, JAVASCRIPT);
    const src = section(4, 1);
    const surface = createSurface({ width: 4, height: 1 });
    fns.SetMapMode.handler([src.dc, 8]);
    fns.SetWindowExtEx.handler([src.dc, 1, 1, 0]);
    const cases = [[0x40000001, 0, 0, 4], [-0x40000001, 4, 0, 4],
        [0x40000000, 0, 4, 0], [-1, 4, 0, 4], [1, 0, 0, -4], [1, 0, 0, 4],
        [1, -0x7fffffff, 0x7fffffff, 4]];
    for (const [cx, origin, x, width] of cases)
    {
        fns.SetViewportExtEx.handler([src.dc, cx, 1, 0]);
        fns.SetViewportOrgEx.handler([src.dc, origin, 0, 0]);
        for (const alpha of [false, true])
        {
            seed(side, pick);
            if (!alpha && cx === 1)
            {
                // The first and last keyed pixels stay outside the accumulated bounds.
                put(side, IN, [0, 0x112233, 0x445566, 0xff000000]);
            }
            bytes.set(data.subarray(OUT, OUT + 16), at);
            bytes.set(data.subarray(IN, IN + 16), src.at);
            const op = alpha ? 'ALPHA_BLEND' : 'TRANSPARENT_BLT';
            const blend = 0xff0000;
            begin(side, op, { width: 4, height: 1, src_x: x, src_width: width,
                src_height: 1, blend_function: blend, last_error: 91 });
            bitmap(side, f.dest, surface, OUT);
            bitmap(side, f.src, surface, IN);
            set(side, { mapped_dc: 1, window_cx: 1, window_cy: 1, viewport_cx: cx,
                viewport_cy: 1, viewport_x: origin }, f.source_dc);
            data.fill(0, RESULT, RESULT + 16);
            bind(side, 'result', RESULT, 16);
            assert.equal(side.raster.outputBytes(side.word), 16);
            withhold(side, f.result_bytes, f.NEED_RESULT, 15);
            withhold(side, f.result_lo, f.BAD_RECORD, side.words[f.dest + f.lo]);
            if (x === 0x7fffffff)
            {
                put(side, RESULT, [-1, -1, 1, 1]);
                bytes.set(data.subarray(RESULT, RESULT + 16), RESULT);
                fns.SetBoundsRect.handler([dc, RESULT, 7]);
            }
            else
            {
                fns.SetBoundsRect.handler([dc, 0, 5]);
            }
            errors.length = 0;
            const args = [dc, 0, 0, 4, 1, src.dc, x, 0, width, 1];
            const answer = alpha ? fns.GdiAlphaBlend.handler([...args, blend])
                : fns.GdiTransparentBlt.handler([...args, 0]);
            const error = errors.at(-1) ?? 91;
            const state = fns.GetBoundsRect.handler([dc, RESULT, 1]);
            if (Math.abs(cx) > 1)
            {
                assert.equal(answer, 0);
                assert.equal(error, alpha ? 87 : 91);
                assert.equal(state, 1);
            }
            const expected = data.slice();
            expected.set(bytes.subarray(at, at + 16), OUT);
            expected.set(bytes.subarray(src.at, src.at + 16), IN);
            expected.set(bytes.subarray(RESULT, RESULT + 16), RESULT);
            compare(side, answer, expected, op + ' mapped edges ' + [cx, origin, x, width],
                { last_error: error });
        }
    }
}

/** @param {Side} side @param {Pick} pick */
function mappedOverlap(side, pick){
    const { f, data, words } = side;
    const { dc, fns, at, bytes, errors } = painted(4, 1, JAVASCRIPT);
    const surface = createSurface({ width: 4, height: 1 });
    const right = 0x7fffffff;
    const blend = 0x800000;
    fns.SetMapMode.handler([dc, 8]);
    // The first target starts at 2^32. The second crosses LONG_MAX in logical units.
    for (const [win, vp, origin, x, from, width] of [[1, 2, 2, right, -1, 1],
        [2, 1, -0x40000000, right, right, 4]])
    {
        seed(side, pick);
        bytes.set(data.subarray(OUT, OUT + 16), at);
        fns.SetWindowExtEx.handler([dc, win, 1, 0]);
        fns.SetViewportExtEx.handler([dc, vp, 1, 0]);
        fns.SetViewportOrgEx.handler([dc, origin, 0, 0]);
        begin(side, 'ALPHA_BLEND', { width, x, height: 1, src_x: from, src_width: width,
            src_height: 1, blend_function: blend, same_dc: 1, last_error: 91 });
        bitmap(side, f.dest, surface, OUT);
        words.copyWithin(f.src, f.dest, f.dest + f.SURFACE_WORDS);
        set(side, { mapped_dc: 1, window_cx: win, window_cy: 1, viewport_cx: vp,
            viewport_cy: 1, viewport_x: origin }, f.dc);
        words.copyWithin(f.source_dc, f.dc, f.dc + f.MAP_WORDS);
        errors.length = 0;
        const answer = fns.GdiAlphaBlend.handler([dc, x, 0, width, 1, dc, from, 0,
            width, 1, blend]);
        assert.equal(answer, Number(win === 1));
        const expected = data.slice();
        expected.set(bytes.subarray(at, at + 16), OUT);
        compare(side, answer, expected, 'same DC ' + [win, vp, origin],
            { last_error: errors.at(-1) ?? 91 });
    }
}

/** @param {Side} side */
function liveMask(side){
    const { f, data, words } = side;
    const { fns, bytes, section } = painted(1, 1, JAVASCRIPT);
    const { dc, bitmap: handle, at } = section(8, 1, { bitCount: 1 });
    const surface = createSurface({ width: 8, height: 1, bitCount: 1, palette: [0, 0xffffff] });
    for (const shift of [0, -1, -2, 1])
    {
        data.set([0xa0, 0x52, 0xb5, 0x78], OUT);
        bytes.set(data.subarray(OUT, OUT + 4), at);
        const rop = 0xff000000;
        begin(side, 'MASK_BLT', { width: 8, height: 1, rop, mask_x: shift, mask_is_dest: 1 });
        bitmap(side, f.dest, surface, OUT);
        words.copyWithin(f.mask_bitmap, f.dest, f.dest + f.SURFACE_WORDS);
        set(side, { matches: 0 }, f.mask_bitmap);
        withhold(side, f.mask_is_dest, f.BAD_RECORD);
        withhold(side, f.mask_is_dest, f.BAD_RECORD, 2);
        withhold(side, f.mask_bitmap + f.columns, f.BAD_RECORD, 7);
        withhold(side, f.mask_bitmap + f.lo, f.BAD_RECORD, words[f.dest + f.lo] + 1);
        const answer = fns.MaskBlt.handler([dc, 0, 0, 8, 1, 0, 0, 0, handle, shift, 0, rop]);
        assert.equal(answer, 1);
        if (shift === 0)
        {
            assert.equal(bytes[at], 0x5f);
        }
        const expected = data.slice();
        expected.set(bytes.subarray(at, at + 4), OUT);
        compare(side, answer, expected, 'live mask ' + shift);
    }
}

/** @typedef {{handler: (args: number[])=>unknown}} DrawCall */
/**
 * @typedef {{dc: number, view: DataView, bytes: Uint8Array,
 *     fns: Record<string, DrawCall>}} PathFixture
 */

/** @param {Side} side @param {PathFixture} machine @param {number[]} matrix */
function world(side, machine, matrix){
    const { dc, fns, view } = machine;
    fns.SetGraphicsMode.handler([dc, 2]);
    matrix.forEach((v, i)=>view.setFloat32(INFO + i * 4, v, true));
    assert.equal(fns.SetWorldTransform.handler([dc, INFO]), 1);
    const [m11, m12, m21, m22, translate_x, translate_y] = matrix.map(floatWord);
    set(side, { mapped_dc: 1, window_cx: 1, window_cy: 1, viewport_cx: 1, viewport_cy: 1,
        world: 1, m11, m12, m21, m22, translate_x, translate_y }, side.f.dc);
}

/** @param {Side} side */
function transformedFrames(side){
    const { data, f } = side;
    const max = 0x7fffffff;
    const dest = createSurface({ width: 12, height: 5 });
    const machine = painted(12, 5, JAVASCRIPT);
    const { dc, fns, at, bytes } = machine;
    const brush = fns.CreateSolidBrush.handler([0xffffff]);
    const cases = [
        [1, 0, 1, 1, 0, 0, 6, 1, 1],
        [0, 1, -1, 0, 7, 0, 6, 1, -1],
        [-1, 0, 0, -1, 8, 4, 6, -1, 1],
        [-1, 0, 1, 1, 6, 0, 6, 1, 1],
        [1, 0, 1, 1, 0, 0, max, 1, 1],
        [2, 0, 1, 1, 0, 0, max - 1, 1, -0x80000000],
    ];
    for (const values of cases)
    {
        const [right, width, height] = values.slice(6);
        const box = [0, 0, right, 4];
        const region = fns.CreateRectRgn.handler(box);
        for (const rop2 of [13, 7])
        {
            machine.fill(0);
            data.fill(0, OUT, OUT + 240);
            fns.SetROP2.handler([dc, rop2]);
            begin(side, 'FRAME_RGN', { width, height, rop2, color: 0xffffff });
            world(side, machine, values.slice(0, 6));
            bitmap(side, f.dest, dest, OUT);
            put(side, CLIP, [32, 1, 1, 16, ...box, ...box]);
            bind(side, 'area', CLIP, 48);
            withhold(side, f.area_ready, f.NEED_AREA);
            withhold(side, f.area_bytes, f.NEED_AREA, 47);
            const answer = fns.FrameRgn.handler([dc, region, brush, width, height]);
            assert.equal(answer, 1);
            const expected = data.slice();
            expected.set(bytes.subarray(at, at + 240), OUT);
            compare(side, answer, expected, 'FrameRgn ' + values + ' ROP2 ' + rop2);
        }
    }
}

/** @param {Side} side */
function independentTiles(side){
    const { f, data } = side;
    const dest = createSurface({ width: 9, height: 9 });
    const entries = [0xff, 0xff0000];
    for (const relative of [-1, 0, 1])
    {
        const { dc, fns, at, bytes, view, pixel } = painted(9, 9, JAVASCRIPT);
        const indexed = relative >= 0;
        const bitCount = indexed ? 4 : 16;
        const first = (data.byteOffset + TILE) / 4;
        begin(side, 'RECTANGLE', { x: 1, y: 1, end_x: 8, end_y: 8, rop2: 13,
            brush: f.BITMAP_BRUSH, color: first, pen_style: 0x10000, pen_width: 2,
            pen_hatch: f.BITMAP_INK, pen_color: first + f.TILE_BYTES / 4, inputs_ready: 1,
            tile_ready: 1, tile_bytes: f.TILE_BYTES, tile_indices: Number(relative === 0),
            pen_tile_ready: 1, pen_tile_bytes: f.TILE_BYTES,
            pen_tile_indices: Number(relative === 1) });
        bitmap(side, f.dest, dest, OUT);
        data.fill(0, OUT, OUT + 324);
        if (indexed)
        {
            put(side, LOG, entries);
            set(side, { logical_count: 2 });
            bind(side, 'logical', LOG, 8);
            view.setUint32(LOG, 0x20300, true);
            bytes.set(data.subarray(LOG, LOG + 8), LOG + 4);
            const palette = fns.CreatePalette.handler([LOG]);
            assert.ok(palette);
            fns.SelectPalette.handler([dc, palette, 0]);
        }
        for (const pen of [0, 1])
        {
            const usage = Number(relative === pen);
            const masks = pen ? [0xf800, 0x7e0, 31] : [31, 0x7e0, 0xf800];
            const table = usage ? [pen, 0] : [pen ? 0xff : 0xff0000, 0];
            const raw = indexed ? 0 : 31;
            const colorsOrMasks = indexed ? usage ? [pen] : table : masks;
            const packed = [40, 1, -1, bitCount << 16 | 1, indexed ? 0 : 3, 4, 0, 0,
                indexed ? 2 : 0, 0, ...colorsOrMasks, raw];
            packed.forEach((v, i)=>view.setUint32(INFO + 4 * i, v, true));
            if (pen)
            {
                [6, usage, INFO].forEach((v, i)=>view.setUint32(RESULT + i * 4, v, true));
            }
            const handle = pen ? fns.ExtCreatePen.handler([0x10000, 2, RESULT, 0, 0])
                : fns.CreateDIBPatternBrushPt.handler([INFO, usage]);
            assert.ok(handle);
            fns.SelectObject.handler([dc, handle]);
            const offset = IN + pen * 4;
            const colors = PAL + pen * 8;
            const pixels = data.byteOffset + offset;
            const palette = indexed ? data.byteOffset + colors : 0;
            put(side, offset, [raw]);
            put(side, colors, table);
            put(side, TILE + pen * f.TILE_BYTES, [7 + pen, pixels, Math.floor(pixels / HIGH),
                2, 1, 1, 1, 2, 0, bitCount, palette, Math.floor(palette / HIGH),
                indexed ? 2 : 0, 0, 0, 0]);
            if (!indexed)
            {
                const [red, green, blue] = masks;
                set(side, { custom: 1, red, green, blue }, pen ? f.pen_tile_masks : f.tile_masks);
            }
        }
        withhold(side, f.pen_tile_bytes, f.NEED_SRC, f.TILE_BYTES - 1);
        withhold(side, f.pen_tile_ready, f.NEED_SRC);
        withhold(side, f.pen_tile_indices, f.BAD_RECORD, 2);
        withhold(side, f.pen_tile_masks + f.custom, f.BAD_RECORD, 2);
        const answer = fns.Rectangle.handler([dc, 1, 1, 8, 8]);
        assert.equal(answer, 1);
        assert.equal(pixel(4, 4), 0xff0000);
        assert.equal(pixel(1, 4), 0xff);
        const expected = data.slice();
        expected.set(bytes.subarray(at, at + 324), OUT);
        compare(side, answer, expected, 'Rectangle tiles ' + relative);
    }
}

/** @param {Side} side */
function largeAngles(side){
    const { data, f, raster, word } = side;
    for (const degrees of [72000000, -72000000, 2 ** 80, 3e38])
    {
        const { fns, dc, at, bytes, view } = painted(9, 9, JAVASCRIPT);
        const pen = 0x135c7f;
        fns.SelectObject.handler([dc, fns.CreatePen.handler([0, 1, pen])]);
        const start = floatWord(degrees);
        const sweep = floatWord(90);
        data.fill(0, OUT, OUT + 324);
        begin(side, 'ANGLE_ARC', { x: 4, y: 4, end_x: 2, src_x: start, src_y: sweep,
            pen_width: 1, pen_color: pen, rop2: 13 });
        bitmap(side, f.dest, createSurface({ width: 9, height: 9 }), OUT);
        assert.equal(raster.roomBytes(word), 3 * 16);
        const answer = fns.AngleArc.handler([dc, 4, 4, 2, start, sweep]);
        assert.equal(answer, 1);
        fns.GetCurrentPositionEx.handler([dc, LOG]);
        const current_x = view.getInt32(LOG, true);
        const current_y = view.getInt32(LOG + 4, true);
        if (degrees === 72000000)
        {
            assert.deepEqual([current_x, current_y], [4, 2]);
        }
        const expected = data.slice();
        expected.set(bytes.subarray(at, at + 324), OUT);
        compare(side, answer, expected, 'AngleArc ' + degrees, { current_x, current_y });
    }
}

/**
 * @param {Side} side @param {PathFixture} machine
 * @param {number} offset @param {number} capacity @param {string} label
 * @param {number[]} [matrix]
 */
function checkedPath(side, machine, offset, capacity, label, matrix){
    const { raster, word, all, f } = side;
    const { dc, fns, bytes, view } = machine;
    begin(side, 'GET_PATH');
    if (matrix)
    {
        world(side, machine, matrix);
    }
    const count = Number(fns.GetPath.handler([dc, 0, 0, 0]));
    bind(side, 'path', offset, capacity);
    assert.equal(raster.draw(word, 0, 0), count, label);
    assert.ok(count >= 0 && count * 9 + 1 <= offset, label);
    const path = new DataView(all.buffer, all.byteOffset + DATA + offset, capacity);
    assert.equal(path.getUint32(f.path_count * 4, true), count, label);
    fns.GetCurrentPositionEx.handler([dc, LOG]);
    assert.equal(path.getInt32(4 * f.position_x, true), view.getInt32(LOG, true));
    assert.equal(path.getInt32(4 * f.position_y, true), view.getInt32(LOG + 4, true));
    if (count === 0)
    {
        return;
    }
    const points = 0x10000;
    const types = points + 8 * count;
    const answer = fns.GetPath.handler([dc, points, types, count]);
    set(side, { point_count: count, inputs_ready: 1 });
    bind(side, 'points', 1, 8 * count);
    bind(side, 'counts', 1 + 8 * count, count);
    withhold(side, f.points_bytes, f.NEED_DEST, 8 * count - 1);
    const expected = all.slice();
    expected.set(bytes.subarray(points, types + count), DATA + 1);
    assert.equal(raster.draw(word, 0, 0), answer, label);
    assert.deepEqual(all, expected, label);
}

/**
 * @param {Side} side @param {import('@bottlify/cellar').MemoryHandle} run
 * @param {Pick} pick
 */
function pathGrants(side, run, pick){
    const { f, raster, word, room, all, words } = side;
    const offset = 48000;
    const address = all.byteOffset + DATA + offset;
    const small = 256;
    for (const kind of ['arc', 'diagonal', 'limit', 'shear', 'rotation', 'cubic'])
    {
        const machine = painted(12, 8, JAVASCRIPT);
        const { dc, fns, errors } = machine;
        const matrix = kind === 'shear' ? [1, 1, 1, 2, -15, 2]
            : kind === 'rotation' ? [0, -2, 1, 0, 8, 41] : null;
        let held = run.place(small, { name: 'gdi' });
        let current = held;
        let capacity = small;
        /** @param {string} op @param {Fields} [args] */
        const prepare = (op, args = {})=>{
            begin(side, op, { ...args, path_lo: current >>> 0,
                path_hi: Math.floor(current / HIGH), path_bytes: capacity, path_ready: 1 });
            if (matrix)
            {
                world(side, machine, matrix);
            }
        };
        /** @param {string} op @param {number} answer @param {Fields} [args] */
        const send = (op, answer, args = {})=>{
            prepare(op, args);
            assert.equal(raster.draw(word, 0, 0), answer, kind + ' ' + op);
        };
        try
        {
            const width = matrix ? 3 : 1;
            fns.SelectObject.handler([dc, fns.CreatePen.handler([0, width, 0])]);
            send('INIT_PATH', 1);
            send('BEGIN_PATH', fns.BeginPath.handler([dc]));
            send('MOVE_TO', fns.MoveToEx.handler([dc, 0, 0, 0]));
            if (kind === 'arc' || kind === 'cubic')
            {
                const src_x = floatWord(72000000);
                const src_y = floatWord(90);
                send('ANGLE_ARC', fns.AngleArc.handler([dc, 4, 4, 2, src_x, src_y]),
                    { x: 4, y: 4, end_x: 2, src_x, src_y });
            }
            else
            {
                const x = kind === 'limit' ? 2 ** 27 : matrix ? 12 + pick(15) : 1024;
                const y = matrix ? 11 + pick(14) : 1024;
                send('LINE_TO', fns.LineTo.handler([dc, x, y]), { x, y });
                if (matrix)
                {
                    send('LINE_TO', fns.LineTo.handler([dc, 3, 5]), { x: 3, y: 5 });
                    send('CLOSE_FIGURE', fns.CloseFigure.handler([dc]));
                }
            }
            send('END_PATH', fns.EndPath.handler([dc]));
            prepare('WIDEN_PATH', { pen_width: width });
            const old = new Uint8Array(run.memory.buffer, held, small);
            const saved = old.slice();
            const before = all.slice();
            const size = raster.outputBytes(word);
            const need = raster.roomBytes(word);
            assert.ok(need >= 0 && need <= SIZE - ROOM);
            assert.ok(size >= 0 && size <= ROOM - DATA - offset);
            assert.deepEqual(all, before);
            if (kind === 'diagonal')
            {
                assert.ok(size > 4096 * f.NODE_BYTES);
                refuse(side, f.NEED_PATH);
                assert.deepEqual(old, saved);
            }
            capacity = Math.max(small, size);
            prepare('COPY_PATH');
            set(side, { path_bytes: small });
            bind(side, 'result', offset, capacity);
            const live = raster.outputBytes(word);
            withhold(side, f.result_bytes, f.NEED_RESULT, live - 1);
            assert.equal(raster.draw(word, 0, 0), 1);
            assert.deepEqual(old, saved);
            assert.deepEqual(all.subarray(DATA + offset, DATA + offset + live),
                saved.subarray(0, live));
            current = address;
            run.give(held);
            held = 0;
            if (kind !== 'arc')
            {
                prepare('WIDEN_PATH', { pen_width: width });
                withhold(side, f.path_ready, f.NEED_PATH);
                const path = new Uint32Array(all.buffer, address, f.PATH_BYTES / 4);
                const phase = path[f.phase];
                path[f.phase] = 3;
                refuse(side, f.BAD_RECORD);
                path[f.phase] = phase;
                if (size > live)
                {
                    withhold(side, f.path_bytes, f.NEED_PATH, size - 1);
                }
                if (need)
                {
                    refuse(side, f.NEED_ROOM, need - 1);
                    const pristine = all.slice();
                    assert.equal(raster.draw(word, address / 4, need), f.BAD_RECORD);
                    assert.deepEqual(all, pristine);
                }
                const original = all.slice();
                const answer = fns.WidenPath.handler([dc]);
                assert.equal(answer, 1);
                assert.equal(raster.draw(word, room, need), answer, kind);
                const done = all.slice();
                all.set(original);
                assert.equal(raster.draw(word, room, need), answer, kind);
                assert.deepEqual(all, done);
                assert.deepEqual(all.subarray(ROOM + need), original.subarray(ROOM + need));
                assert.equal(words[f.last_error], errors.at(-1) ?? 0);
            }
            if (matrix)
            {
                // Compare the stored device path and the inverse logical projection separately.
                checkedPath(side, machine, offset, capacity, kind + ' logical', matrix);
                world(side, machine, [1, 0, 0, 1, 0, 0]);
            }
            checkedPath(side, machine, offset, capacity, kind);
        }
        finally
        {
            if (held)
            {
                run.give(held);
            }
        }
    }
}

for (const wide of [false, true])
{
    test(`GDI device raster in Cellar memory${wide ? 64 : 32}`, async()=>{
        assert.equal(SOURCE_SHA256, sourceDigest(PARTS.raster));
        const run = await createMemory({ memory: { hot: 32 << 20, reserve: wide ? HIGH : 0 },
            threads: 2, small: 1 << 16 });
        const low = run.place(SIZE, { name: 'gdi' });
        const high = wide ? run.place(HIGH, { reaching: true, name: 'gdi' }) : 0;
        try
        {
            assert.equal(run.address, wide ? 'i64' : 'i32');
            const at = low + (wide ? HIGH : 0);
            if (wide)
            {
                run.reach(high, at - high, at - high + SIZE);
            }
            const guard = new Uint8Array(run.memory.buffer, low, SIZE).fill(0x71);
            const side = fixture(run, at);
            const pick = random(0xb72d45);
            blits(side, pick);
            glyphs(side, pick);
            dibs(side, pick);
            pictureDibs(side, pick);
            exchange(side, pick);
            pictures(side, pick);
            patterns(side, pick);
            palettes(side);
            tables(side);
            lines(side, pick);
            mapped(side);
            textEdges(side);
            narrowFlood(side);
            aliasedStretch(side);
            longStroke(side);
            reflectedBlits(side, pick);
            blendEdges(side, pick);
            mappedOverlap(side, pick);
            liveMask(side);
            transformedFrames(side);
            independentTiles(side);
            largeAngles(side);
            pathGrants(side, run, pick);
            if (wide)
            {
                assert.ok(guard.every(value=>value === 0x71));
            }
        }
        finally
        {
            run.give(low);
            if (wide)
            {
                run.give(high);
            }
            run.close();
        }
    });
}
