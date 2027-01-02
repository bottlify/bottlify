/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMemory } from '@bottlify/cellar';
import { rustModule } from '../../../../system/rust-module.js';
import { painted } from '../../../win32/gdi32/fixtures.test.js';
import { createGdiDrawing } from '../reference/context.js';
import { createSurface, dibPitch, MONOCHROME } from '../surface.js';
import { RASTER_32, RASTER_64 } from './raster.bytes.js';
import { createRaster } from './raster.js';

/** gdi32 over the JavaScript the crate is compared with. */
const JAVASCRIPT = { draws: createGdiDrawing };

const HIGH = 2 ** 32;
const ROOM = 16384;
const SIZE = 49152;
const WIDTH = 39;
const HEIGHT = 37;
const DEST = 31;
const TABLE = 6144;
const POINTS = 7301;
const COUNTS = 8103;
const DASHES = 8194;
const CACHE = 12288;
const POSITION = 0x3000;
const BRUSH = 0x3100;
const GEO = 0x10000;

const NAMES = ['LineTo', 'Polyline', 'PolylineTo', 'Polygon', 'PolyPolygon', 'PolyPolyline',
    'Rectangle', 'Ellipse', 'RoundRect', 'Arc', 'ArcTo', 'Chord', 'Pie', 'AngleArc'];
const OPS = ['LINE_TO', 'POLYLINE', 'POLYLINE_TO', 'POLYGON', 'POLY_POLYGON', 'POLY_POLYLINE',
    'RECTANGLE', 'ELLIPSE', 'ROUND_RECT', 'ARC', 'ARC_TO', 'CHORD', 'PIE', 'ANGLE_ARC'];

/** @typedef {Record<string, number>} Fields */
/** @typedef {ReturnType<typeof fixture>} Side */
/** @typedef {ReturnType<typeof painted>} Machine */
/** @typedef {(below: number) => number} Pick */

/** @param {number} seed @returns {Pick} */
function numbers(seed){
    return below=>{
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor(seed / HIGH * below);
    };
}

/** @param {number} value */
function bits(value){
    return new Uint32Array(new Float32Array([value]).buffer)[0];
}

/** @param {import('@bottlify/cellar').MemoryHandle} run @param {number} at */
function fixture(run, at){
    const raster = createRaster(run, ROOM);
    const f = raster.layout;
    const data = new Uint8Array(run.memory.buffer, at, SIZE);
    const scratch = new Uint8Array(run.memory.buffer, raster.room * 4, ROOM);
    const words = new Uint32Array(run.memory.buffer, raster.word * 4, f.WORDS);
    const raw = rustModule(run.memory, RASTER_32, RASTER_64);
    const draw = /** @type {(...args: number[]) => number} */ (raw.draw);
    const query = /** @type {(word: number) => number} */ (raw.room_bytes);
    const fields = ['points_lo', 'points_hi', 'points_bytes', 'point_count',
        'counts_lo', 'counts_hi', 'counts_bytes', 'ring_count',
        'dashes_lo', 'dashes_hi', 'dashes_bytes', 'dash_count',
        'inputs_ready', 'current_x', 'current_y'];
    assert.deepEqual(fields.map(name=>f[name]), fields.map((_, i)=>f.src + i));
    assert.deepEqual(OPS.map(name=>f[name]), [54, 4, 6, 3, 8, 7, 43, 42, 44, 45, 55, 46, 47, 41]);
    const aliases = [f.end_x, f.end_y, f.rop2, f.fill_mode, f.direction, f.pen_style,
        f.pen_width, f.pen_color, f.pen_hatch, f.miter_limit];
    assert.deepEqual(aliases, [f.width, f.height, f.rop, f.mode, f.mode, f.constant_alpha,
        f.per_pixel, f.key, f.text, f.src_background]);
    assert.deepEqual([f.FILL_RECT, f.FRAME_RECT, f.BITMAP_BRUSH, f.BITMAP_INK],
        [0x202, 0x203, 3, 0x100]);
    return { raster, data, scratch, words, f, draw, query };
}

/** @param {Side} side @param {Fields} fields @param {number} [base] */
function set({ raster, f }, fields, base = 0){
    for (const [name, value] of Object.entries(fields))
    {
        assert.ok(Object.hasOwn(f, name), name);
        raster.set(base + f[name], value);
    }
}

/** @param {Side} side @param {number} format @param {number} pitch */
function destination(side, format, pitch){
    const { data, f } = side;
    const at = data.byteOffset + DEST;
    const table = data.byteOffset + TABLE;
    set(side, { id: 21, lo: at >>> 0, hi: Math.floor(at / HIGH), bytes: pitch * HEIGHT,
        ready: 1, columns: WIDTH, rows: HEIGHT, pitch, format,
        entries: format <= 8 ? 1 << format : 0, palette_lo: table >>> 0,
        palette_hi: Math.floor(table / HIGH),
        matches: format <= 8 ? (data.byteOffset + CACHE) / 4 : 0 }, f.dest);
}

/** @param {Side} side @param {string} name @param {number} offset @param {number[]} values */
function input(side, name, offset, values){
    const at = side.data.byteOffset + offset;
    const view = new DataView(side.data.buffer, at, values.length * 4);
    values.forEach((v, i)=>view.setInt32(i * 4, v, true));
    set(side, { [name + '_lo']: at >>> 0, [name + '_hi']: Math.floor(at / HIGH),
        [name + '_bytes']: view.byteLength });
}

/** @param {Uint8Array} actual @param {Uint8Array} expected @param {string} where */
function compare(actual, expected, where){
    if (!Buffer.from(actual.buffer, actual.byteOffset, actual.length).equals(expected))
    {
        const i = actual.findIndex((v, j)=>v !== expected[j]);
        assert.fail(`${where} byte ${i} got ${actual[i]}, expected ${expected[i]}`);
    }
}

/** @param {Side} side @param {number} status @param {string} where
 * @param {number} [bytes] @param {number} [room] */
function refuse(side, status, where, bytes = ROOM, room = side.raster.room){
    const { raster, data, scratch, words, draw } = side;
    const before = data.slice();
    const clean = scratch.slice();
    const command = words.slice();
    assert.equal(draw(raster.word, room, bytes), status, where);
    assert.deepEqual(words, command, where);
    compare(data, before, where);
    compare(scratch, clean, where);
}

/**
 * The first pass is uninterrupted. Restore the entire allocation for the second, including
 * the persistent palette map, and supply each missing range in turn.
 * @param {Side} side @param {number} answer @param {Uint8Array} pixels
 * @param {number} x @param {number} y @param {string} where
 */
function check(side, answer, pixels, x, y, where){
    const { raster, f, words, data, scratch, draw } = side;
    const before = data.slice();
    const command = words.slice();
    const result = command.slice();
    result[f.current_x] = x;
    result[f.current_y] = y;
    const clean = scratch.fill(0x9b).slice();
    const required = raster.roomBytes();
    assert.ok(required >= 0 && required <= ROOM, where);
    assert.deepEqual(words, command, where);
    compare(data, before, where);
    compare(scratch, clean, where);
    assert.equal(raster.draw(), answer, where);
    assert.deepEqual(words, result, where);
    const expected = before.slice();
    expected.set(pixels, DEST);
    if (answer && words[f.dest + f.entries])
    {
        expected.set(data.subarray(CACHE, CACHE + f.MATCH_BYTES), CACHE);
    }
    compare(data, expected, where);
    compare(scratch.subarray(required), clean.subarray(required), where);
    const used = scratch.slice();
    if (!answer)
    {
        compare(data, before, where);
        compare(scratch, clean, where);
        return;
    }
    scratch.set(clean);
    words.set(command);
    data.set(before);
    words[f.dest + f.ready] = 0;
    if (words[f.points_lo] || words[f.points_hi] || words[f.dash_count]
        || words[f.brush] === f.BITMAP_BRUSH || words[f.pen_hatch] === f.BITMAP_INK)
    {
        words[f.inputs_ready] = 0;
        refuse(side, f.NEED_SRC, where);
        words[f.inputs_ready] = 1;
    }
    for (const index of [f.points_bytes, f.counts_bytes, f.dashes_bytes])
    {
        if (words[index])
        {
            words[index]--;
            refuse(side, f.NEED_SRC, where);
            words[index]++;
        }
    }
    const empty = [f.ARC, f.CHORD, f.PIE, f.RECTANGLE, f.ROUND_RECT, f.ELLIPSE]
        .includes(words[f.operation]) && (words[f.x] === words[f.end_x]
            || words[f.y] === words[f.end_y]);
    refuse(side, empty ? answer : f.NEED_DEST, where);
    words[f.dest + f.ready] = 1;
    if (required)
    {
        refuse(side, f.NEED_ROOM, where, required - 1);
    }
    assert.equal(draw(raster.word, raster.room, required), answer, where);
    assert.deepEqual(words, result, where);
    compare(data, expected, where);
    compare(scratch, used, where);
}

/** @param {Machine} machine @param {number} dc @param {Fields} a @param {number[]} runs */
function select({ fns, view }, dc, a, runs){
    const brush = a.brush === 1 ? fns.GetStockObject.handler([5])
        : a.brush === 2 ? fns.CreateHatchBrush.handler([a.hatch, a.color])
            : fns.CreateSolidBrush.handler([a.color]);
    view.setUint32(BRUSH, a.pen_hatch ? 2 : 0, true);
    view.setUint32(BRUSH + 4, a.pen_color, true);
    view.setUint32(BRUSH + 8, a.pen_hatch ? a.pen_hatch - 1 : 0, true);
    runs.forEach((v, i)=>view.setUint32(DASHES + i * 4, v, true));
    const pen = a.pen_style & GEO
        ? fns.ExtCreatePen.handler([a.pen_style, a.pen_width, BRUSH, runs.length,
            runs.length ? DASHES : 0])
        : fns.CreatePen.handler([a.pen_style, a.pen_width, a.pen_color]);
    assert.ok(brush && pen);
    fns.SelectObject.handler([dc, pen]);
    fns.SelectObject.handler([dc, brush]);
    fns.SetBkColor.handler([dc, a.background]);
    fns.SetBkMode.handler([dc, 1 + a.opaque]);
    fns.SetBrushOrgEx.handler([dc, a.origin_x, a.origin_y, 0]);
    fns.SetROP2.handler([dc, a.rop2]);
    fns.SetPolyFillMode.handler([dc, a.mode]);
    fns.SetArcDirection.handler([dc, a.mode]);
    fns.SetMiterLimit.handler([dc, a.miter_limit, 0]);
    fns.SelectClipRgn.handler([dc, 0]);
    if (a.clipped)
    {
        fns.IntersectClipRect.handler([dc, a.left, a.top, a.right, a.bottom]);
    }
}

/** @param {Side} side @param {number} format @param {number} seed */
function program(side, format, seed){
    const { raster, data, f } = side;
    const pick = numbers(seed);
    const machine = painted(1, 1, JAVASCRIPT);
    const { fns, view, bytes } = machine;
    const bitCount = format === f.RGB_565 ? 16 : format;
    const masks = format === f.RGB_565 ? [0xf800, 0x7e0, 0x1f] : undefined;
    const { dc, at } = machine.section(WIDTH, HEIGHT, { bitCount, masks });
    const pitch = dibPitch(WIDTH, bitCount);
    const pixels = bytes.subarray(at, at + pitch * HEIGHT);
    data.fill(0xa6);
    data.fill(0, CACHE, CACHE + f.MATCH_BYTES);
    for (let i = 0; i < pixels.length; i++)
    {
        pixels[i] = pick(256);
    }
    data.set(pixels, DEST);
    if (bitCount <= 8)
    {
        const count = 1 << bitCount;
        for (let i = 2; i < count; i++)
        {
            view.setUint32(TABLE + 4 * (i - 2), pick(1 << 24), true);
        }
        if (count > 2)
        {
            assert.equal(fns.SetDIBColorTable.handler([dc, 2, count - 2, TABLE]), count - 2);
        }
        assert.equal(fns.GetDIBColorTable.handler([dc, 0, count, TABLE]), count);
        data.set(bytes.subarray(TABLE, TABLE + count * 4), TABLE);
    }
    const position = ()=>{
        assert.equal(fns.GetCurrentPositionEx.handler([dc, POSITION]), 1);
        return [view.getInt32(POSITION, true), view.getInt32(POSITION + 4, true)];
    };
    /**
     * @param {string} name @param {number[]} args @param {Fields} change
     * @param {number[]} [points] @param {number[]} [counts] @param {number[]} [runs]
     */
    const step = (name, args, change, points = [], counts = [], runs = [])=>{
        raster.clear();
        destination(side, format, pitch);
        const [current_x, current_y] = position();
        const [x = 0, y = 0, end_x = 0, end_y = 0, src_x = 0, src_y = 0,
            src_width = 0, src_height = 0] = args;
        /** @type {Fields} */
        const a = { operation: f[OPS[NAMES.indexOf(name)]], current_x, current_y,
            x, y, end_x, end_y, src_x, src_y, src_width, src_height,
            inputs_ready: 1, point_count: points.length / 2, ring_count: counts.length,
            dash_count: runs.length, mode: 1, rop2: 13, background: 0x493729, opaque: 0,
            pen_color: 0xffffff, pen_style: 0, pen_width: 1, pen_hatch: 0,
            miter_limit: bits(10), brush: 0, color: 0x123456, hatch: 0, origin_x: -3,
            origin_y: 4, clipped: 0, ...change };
        if (name === 'AngleArc')
        {
            a.src_x = args[3];
            a.src_y = args[4];
        }
        set(side, a);
        select(machine, dc, a, runs);
        let given = args;
        if (name.startsWith('Poly'))
        {
            input(side, 'points', POINTS, points);
            points.forEach((v, i)=>view.setInt32(POINTS + i * 4, v, true));
            given = [POINTS, points.length / 2];
            if (counts.length)
            {
                input(side, 'counts', COUNTS, counts);
                counts.forEach((v, i)=>view.setUint32(COUNTS + i * 4, v, true));
                given = [POINTS, COUNTS, counts.length];
            }
        }
        if (runs.length)
        {
            input(side, 'dashes', DASHES, runs);
        }
        const answer = fns[name].handler([dc, ...given]);
        const [afterX, afterY] = position();
        const where = JSON.stringify({ seed, format, name, args, change, points, counts, runs });
        check(side, answer, pixels, afterX, afterY, where);
    };

    if (bitCount === 1)
    {
        assert.deepEqual([view.getUint32(TABLE, true), view.getUint32(TABLE + 4, true)],
            [0, 0xffffff]);
        pixels[0] = 0xff;
        data[DEST] = 0xff;
        fns.MoveToEx.handler([dc, 0, 0, 0]);
        step('LineTo', [1, 0], { pen_color: 0x808080, background: 0x10ff0001,
            opaque: 1, rop2: 13 });
        assert.equal(pixels[0], 0x7f, 'grey contrasts with DIBINDEX white');
        pixels[0] = 0x3f;
        data[DEST] = 0x3f;
        step('LineTo', [2, 0], { pen_color: 0x808080, background: 0x10ffffff });
        assert.equal(pixels[0], 0x7f, 'missing background entry resolves to black');
    }
    if (bitCount === 32)
    {
        pixels.fill(0xff, 0, 4);
        data.set(pixels, DEST);
        fns.MoveToEx.handler([dc, 0, 0, 0]);
        step('LineTo', [1, 0], { pen_color: 0x10ff0001, opaque: 1, rop2: 13 });
        assert.equal(view.getUint32(at, true), 0, 'DIBINDEX without a table is black');
        step('Rectangle', [1, 1, 6, 6], { color: 0x10ff0001, pen_style: 5 });
        assert.equal(view.getUint32(at + pitch + 4, true), 0, 'brush without a table');
    }
    for (const [x, y] of [[8, 4], [-8, 4], [4, -8], [-4, -8], [8, -4], [-8, -4],
        [4, 8], [-4, 8], [0, 0]])
    {
        fns.MoveToEx.handler([dc, 12, 12, 0]);
        step('LineTo', [12 + x, 12 + y], { rop2: 7 });
    }
    step('Polyline', [], { pen_style: 3, opaque: 1, clipped: 1,
        left: 3, top: 4, right: 33, bottom: 36 }, [-17, 7, 18, 7, 18, 20, 2, 20]);
    step('Polyline', [], {}, [4, 5]);
    step('PolylineTo', [], { pen_width: 5 });
    step('Polygon', [], {}, []);
    for (let rop2 = 1; rop2 <= 16; rop2++)
    {
        step('Rectangle', [3, rop2, 33, rop2 + 6], { rop2, pen_style: 1 + rop2 % 4,
            pen_color: 0x9bca41, opaque: rop2 & 1, brush: 2, hatch: rop2 % 6 });
    }
    if (bitCount <= 8)
    {
        step('Rectangle', [1, 23, 36, 34], { pen_color: 0x10ff0001, color: 0x10ff0002 });
    }
    const rings = [1, 1, 36, 1, 36, 36, 1, 36, 6, 6, 26, 6, 26, 34, 6, 34];
    for (const mode of [1, 2])
    {
        step('PolyPolygon', [], { mode, pen_style: 5, rop2: 7 }, rings, [4, 4]);
    }
    step('PolyPolygon', [], {}, rings.slice(0, 10), [4, 1]);
    step('PolyPolyline', [], { pen_style: GEO | 0x2207, pen_width: 3, rop2: 7 },
        rings, [4, 4], [3, 1, 2]);
    step('Polyline', [], { pen_style: GEO | 0x2201, pen_width: 3 },
        [-30000001, 7, 20000000, 9]);
    step('Polyline', [], { pen_style: GEO | 0x1107, pen_width: 4, pen_hatch: 3 },
        [1, 1, 25, 30, 25, 30, 6, 33], [], [4, 0, 3, 2]);
    step('Polyline', [], { pen_width: 7, rop2: 7 }, [3, 3, 30, 30, 3, 30, 30, 3]);
    step('Rectangle', [29, 21, 2, 3], { pen_style: 5 });
    step('Rectangle', [2, 3, 2, 8], { pen_width: 5 });
    step('Rectangle', [3, 3, 4, 4], { pen_width: 7 });
    step('Rectangle', [2, 2, 34, 36], { pen_width: 5, pen_style: GEO | 0x2006 });
    step('Ellipse', [2, 4, 3, 23], { pen_style: 2, rop2: 7 });
    step('Ellipse', [2, 4, 31, 33], { pen_width: 3, pen_style: GEO | 0x2006 });
    step('RoundRect', [2, 2, 33, 35, -7, 12], { pen_style: 1 });
    step('RoundRect', [2, 2, 33, 35, 1, 12], { brush: 1, pen_style: 4 });
    step('Arc', [2, 2, 31, 31, 31, 16, 31, 16], { pen_style: 4 });
    step('Arc', [2, 3, 18, 3, 0, 0, 1, 1], {});
    step('Pie', [1, 4, 33, 35, 18, 2, 29, 16], { mode: 2, brush: 2, hatch: 5 });
    step('Chord', [3, 4, 31, 36, 31, 20, 17, 4], { rop2: 7 });
    step('ArcTo', [2, 2, 31, 31, 31, 16, 16, 2], { mode: 2, pen_style: 5 });
    step('AngleArc', [10, 10, 5, 0, 0], {});
    assert.equal(raster.roomBytes(), 2 * 16, 'a zero sweep still has one segment');
    step('AngleArc', [18, 16, 12, bits(90), bits(-450)], { pen_style: 1 });
    step('AngleArc', [1, 1, -1, 0, 0], {});
    step('AngleArc', [1, 1, 4, bits(Infinity), 0], {});
    for (let i = 0; i < 112; i++)
    {
        const name = NAMES[i % NAMES.length];
        const geometric = pick(3) === 0;
        const style = geometric ? GEO | pick(7) | pick(3) << 8 | pick(3) << 12 : pick(7);
        const penWidth = pick(2) ? 1 : pick(8);
        const change = { pen_style: style, pen_width: penWidth, pen_color: pick(1 << 24),
            pen_hatch: geometric && (style & 15) !== 5 && pick(3) === 0 ? 1 + pick(6) : 0,
            brush: pick(3), color: pick(1 << 24), hatch: pick(6), opaque: pick(2),
            background: pick(1 << 24), origin_x: pick(19) - 10, origin_y: pick(19) - 10,
            rop2: 1 + i % 16, mode: 1 + pick(2), miter_limit: bits(1 + pick(11)),
            clipped: pick(2), left: pick(16) - 3, top: pick(16) - 4,
            right: 20 + pick(24), bottom: 20 + pick(26) };
        const coordinate = ()=>pick(62) - 12;
        if (name.startsWith('Poly'))
        {
            const counts = name === 'PolyPolygon' || name === 'PolyPolyline'
                ? [2 + pick(6), 2 + pick(6)] : [];
            const count = counts.length ? counts[0] + counts[1] : 2 + pick(10);
            step(name, [], change, Array.from({ length: count * 2 }, coordinate), counts);
        }
        else if (name === 'AngleArc')
        {
            step(name, [15, 20, pick(24), bits(pick(361)), bits(pick(900) - 450)], change);
        }
        else if (name === 'LineTo')
        {
            step(name, [coordinate(), coordinate()], change);
        }
        else
        {
            const box = [pick(16) - 7, pick(16) - 7, 17 + pick(30), 17 + pick(30)];
            const extra = ['Rectangle', 'Ellipse'].includes(name) ? 0
                : name === 'RoundRect' ? 2 : 4;
            step(name, [...box, ...Array.from({ length: extra }, coordinate)], change);
        }
    }
}

/** @param {Side} side @param {number} color */
function brushBoxes(side, color){
    const { data, raster, f } = side;
    const pitch = 8;
    const pixels = new Uint8Array(pitch * HEIGHT).fill(0x5a);
    const surface = createSurface({ width: WIDTH, height: HEIGHT, pitch, bytes: pixels,
        bitCount: 1, topDown: false, mono: true, palette: [...MONOCHROME] });
    const drawing = createGdiDrawing({ objects: {
        get: handle=>({ handle, type: 'brush', attributes: { color, style: 0 },
            stock: false, selectCount: 0 }),
    } });
    data.set(pixels, DEST);
    for (const rop2 of [13, 7, 6, 11])
    {
        drawing.bind(1, surface, { rop2, bkMode: 1, bkColor: 0, textColor: 0xffffff });
        drawing.setBrushOrgEx(1, -3, 5);
        for (const operation of [f.FILL_RECT, f.FRAME_RECT])
        {
            for (const end_x of [35, 4, 2])
            {
                raster.clear();
                destination(side, f.MONO_DDB, pitch);
                set(side, { operation, rop2, color, origin_x: -3, origin_y: 5, x: 3, y: 1,
                    end_x, end_y: 36 });
                raster.set(f.dest + f.bottom_up, 1);
                const rect = { left: 3, top: 1, right: end_x, bottom: 36 };
                const answer = operation === f.FILL_RECT
                    ? drawing.fillRect(1, rect, 9) : drawing.frameRect(1, rect, 9);
                check(side, Number(answer), pixels, 0, 0,
                    `brush ${operation} ${rop2} ${end_x} color ${color}`);
            }
        }
        drawing.release(1);
    }
}

/** @param {Side} side */
function tiles(side){
    const { raster, data, f } = side;
    const descriptor = 9216;
    const source = 9421;
    const word = (data.byteOffset + descriptor) / 4;
    const pitch = WIDTH * 4;
    const bytes = new Uint8Array(pitch * HEIGHT).fill(0xc3);
    data.set(bytes, DEST);
    const surface = createSurface({ width: WIDTH, height: HEIGHT, pitch, bytes, topDown: true });
    const background = 0x112233;
    const foreground = 0xf0af42;
    assert.equal(f.TILE_TEXT, f.SURFACE_WORDS);
    assert.equal(f.TILE_BYTES, f.TILE_TEXT * 4 + 4);
    const tile = new Uint32Array(data.buffer, word * 4, f.TILE_BYTES / 4);
    const pick = numbers(436);
    for (const bitCount of [1, 32])
    {
        const row = bitCount === 1 ? 2 : 12;
        const pixels = Uint8Array.from({ length: row * 2 }, ()=>pick(256));
        const pattern = { width: 3, height: 2, bitCount, pixels };
        data.set(pixels, source);
        const at = data.byteOffset + source;
        tile.fill(0);
        tile[f.id] = 77;
        tile[f.lo] = at >>> 0;
        tile[f.hi] = Math.floor(at / HIGH);
        tile[f.bytes] = pixels.length;
        tile[f.columns] = 3;
        tile[f.rows] = 2;
        tile[f.pitch] = row;
        tile[f.format] = bitCount === 1 ? f.MONO_DDB : 32;
        tile[f.TILE_TEXT] = foreground;
        const drawing = createGdiDrawing({ objects: {
            get: handle=>({ handle, type: handle === 2 ? 'pen' : 'brush', stock: false,
                selectCount: 0, attributes: handle === 2
                    ? { style: 0, extended: GEO, width: 5, brushStyle: 3, ink: 3, color: 0 }
                    : { style: 3, pattern } }),
        } });
        drawing.bind(1, surface, { rop2: 7, bkMode: 1, bkColor: background,
            textColor: foreground, pen: 2, brush: 3 });
        drawing.setBrushOrgEx(1, 11, -9);
        raster.clear();
        destination(side, 32, pitch);
        set(side, { operation: f.RECTANGLE, pen_style: GEO, pen_width: 5,
            pen_hatch: f.BITMAP_INK, pen_color: word, brush: f.BITMAP_BRUSH, color: word,
            origin_x: 11, origin_y: -9, rop2: 7, x: 2, y: 1, end_x: 35, end_y: 35,
            background, inputs_ready: 1 });
        refuse(side, f.NEED_SRC, 'tile bytes withheld');
        tile[f.ready] = 1;
        for (const field of [f.columns, f.rows])
        {
            const dimension = tile[field];
            for (const invalid of [0, -1])
            {
                tile[field] = invalid;
                assert.equal(raster.roomBytes(), f.BAD_RECORD);
                refuse(side, f.BAD_RECORD, 'nonpositive tile dimension');
            }
            tile[field] = dimension;
        }
        tile[f.bytes]--;
        refuse(side, f.BAD_RECORD, 'short tile');
        tile[f.bytes]++;
        tile[f.lo] = (data.byteOffset + DEST) >>> 0;
        refuse(side, f.BAD_RECORD, 'tile aliases destination');
        tile[f.lo] = at >>> 0;
        raster.set(f.pen_color, raster.word);
        refuse(side, f.BAD_RECORD, 'tile descriptor in command');
        raster.set(f.pen_color, word);
        const answer = drawing.rectangle(1, 2, 1, 35, 35);
        check(side, Number(answer), bytes, 0, 0, `bitmap brush and pen ${bitCount}`);
    }
}

/** @param {Side} side */
function malformed(side){
    const { words, data, raster, f, query } = side;
    raster.clear();
    destination(side, 8, 40);
    data.fill(0, CACHE, CACHE + f.MATCH_BYTES);
    input(side, 'points', POINTS, [3, 5, 32, 1, 21, 33, 6, 9, 8, 0, 17, 26]);
    input(side, 'counts', COUNTS, [3, 3]);
    input(side, 'dashes', DASHES, [3, 2, 1]);
    set(side, { operation: f.POLY_POLYGON, point_count: 6, ring_count: 2, dash_count: 3,
        pen_style: GEO | 7, pen_width: 5, rop2: 7, inputs_ready: 1 });
    const good = words.slice();
    const required = raster.roomBytes();
    assert.ok(required > 0 && required <= ROOM);
    /** @param {Fields} edit @param {number} [status] @param {number} [base] */
    const reject = (edit, status = f.BAD_RECORD, base = 0)=>{
        words.set(good);
        set(side, edit, base);
        const snapshot = data.slice();
        const command = words.slice();
        const label = JSON.stringify(edit);
        assert.equal(query(raster.word), status, label);
        assert.deepEqual(words, command, label);
        compare(data, snapshot, label);
        refuse(side, status, label);
    };
    reject({ inputs_ready: 2 });
    reject({ dash_count: 17 });
    reject({ point_count: 5 });
    reject({ point_count: 0x20000000 });
    reject({ ring_count: 0 }, 0);
    reject({ ring_count: 65537 }, 0);
    reject({ points_lo: 0, points_hi: 0 }, 0);
    reject({ points_hi: 0xffffffff, points_lo: 0xfffffff8 });
    reject({ counts_lo: good[f.points_lo] + 4 });
    reject({ dashes_lo: good[f.counts_lo] + 1 });
    reject({ counts_hi: 0, counts_lo: raster.word * 4 + 4 });
    reject({ points_lo: good[f.dest + f.lo] - 3 });
    reject({ points_lo: good[f.dest + f.palette_lo] });
    reject({ dashes_lo: (data.byteOffset + CACHE) >>> 0 });
    reject({ counts_bytes: 7 }, f.NEED_SRC);
    reject({ dashes_bytes: 11 }, f.NEED_SRC);
    reject({ points_bytes: 47 }, f.NEED_SRC);
    reject({ rop2: 0 });
    reject({ rop2: 17 });
    reject({ mode: 3 });
    reject({ pen_width: -1 });
    reject({ miter_limit: bits(NaN) });
    reject({ brush: 9 }, f.UNSUPPORTED);
    reject({ pen_style: GEO | 9 }, f.UNSUPPORTED);
    reject({ pen_hatch: 7 }, f.UNSUPPORTED);
    reject({ pitch: 38 }, f.BAD_RECORD, f.dest);
    reject({ bytes: 40 * HEIGHT - 1 }, f.BAD_RECORD, f.dest);
    reject({ ready: 2 }, f.BAD_RECORD, f.dest);
    reject({ matches: raster.word }, f.BAD_RECORD, f.dest);
    const short = data.buffer.byteLength - 256 * 4 + 1;
    reject({ palette_lo: short >>> 0, palette_hi: Math.floor(short / HIGH) },
        f.BAD_RECORD, f.dest);
    reject({ palette_lo: good[f.dest + f.lo], palette_hi: good[f.dest + f.hi] },
        f.BAD_RECORD, f.dest);
    const cached = new Uint32Array(data.buffer, data.byteOffset + CACHE, 1);
    cached[0] = 4097;
    reject({});
    cached[0] = 0;
    words.set(good);
    for (const offset of [POINTS, COUNTS, DASHES, CACHE, TABLE, DEST])
    {
        const room = Math.floor((data.byteOffset + offset) / 4);
        refuse(side, f.BAD_RECORD, 'scratch overlap', required, room);
    }
    words[f.points_lo] = raster.room * 4;
    words[f.points_hi] = 0;
    refuse(side, f.BAD_RECORD, 'points in scratch');
    words.set(good);
    input(side, 'counts', COUNTS, [3, 1]);
    refuse(side, 0, 'short last ring');
    input(side, 'counts', COUNTS, [3, 3]);
    for (const runs of [[0, 0, 0], [1, 2, -1]])
    {
        input(side, 'dashes', DASHES, runs);
        refuse(side, f.BAD_RECORD, 'invalid dash');
    }
    input(side, 'dashes', DASHES, [3, 2, 1]);
    assert.deepEqual(words, good);
    assert.equal(raster.draw(), 1);
}

/** @param {Side} side */
function extremes(side){
    const { raster, data, f } = side;
    raster.clear();
    const pitch = WIDTH * 4;
    destination(side, 32, pitch);
    const pixels = new Uint8Array(pitch * HEIGHT);
    data.set(pixels, DEST);
    const lo = -0x80000000;
    const hi = 0x7fffffff;
    set(side, { operation: f.LINE_TO, current_x: lo, current_y: lo, x: hi, y: hi,
        rop2: 13, pen_color: 0x102030, clipped: 1, left: 2, top: 4, right: 12, bottom: 9 });
    for (let i = 4; i < 9; i++)
    {
        new DataView(pixels.buffer).setUint32(i * pitch + i * 4, 0x302010, true);
    }
    check(side, 1, pixels, hi, hi, 'signed endpoints');
    set(side, { x: 0, y: 0, bottom: 0, pen_width: 7 });
    check(side, 1, pixels, 0, 0, 'empty clip still moves');
    set(side, { operation: f.ARC, x: lo, y: lo, end_x: hi, end_y: hi });
    refuse(side, f.UNSUPPORTED, 'too many arc vertices');
    set(side, { operation: f.ANGLE_ARC, x: 0, y: 0, end_x: hi, src_x: 0, src_y: bits(90) });
    assert.equal(raster.roomBytes(), (8192 + 1) * 16, 'AngleArc bounds the step count');
    refuse(side, f.NEED_ROOM, 'short room for capped AngleArc');
    set(side, { src_y: bits(60000000) });
    refuse(side, f.UNSUPPORTED, 'AngleArc sweep outside the supported range');
}

for (const wide of [false, true])
{
    test(`GDI figures and strokes in shared memory${wide ? 64 : 32}`, async()=>{
        const run = await createMemory({ memory: { hot: 32 << 20, reserve: wide ? HIGH : 0 },
            threads: 2, small: 1 << 16 });
        assert.equal(run.address, wide ? 'i64' : 'i32');
        const low = run.place(SIZE, { name: 'raster' });
        const placed = wide ? run.place(HIGH, { reaching: true, name: 'raster' }) : 0;
        const at = low + (wide ? HIGH : 0);
        if (wide)
        {
            run.reach(placed, at - placed, at - placed + SIZE);
        }
        const side = fixture(run, at);
        const guard = new Uint8Array(run.memory.buffer, low, SIZE).fill(0xb7);
        try
        {
            for (const format of [32, 24, 16, side.f.RGB_565, 8, 4, 1])
            {
                program(side, format, 0x52a700 + format);
            }
            for (const color of [0x517293, 0x10ff0001, 0x10ff0002])
            {
                brushBoxes(side, color);
            }
            tiles(side);
            malformed(side);
            extremes(side);
            if (wide)
            {
                assert.ok(guard.every(value=>value === 0xb7));
            }
        }
        finally
        {
            side.raster.dispose();
            run.give(low);
            if (wide)
            {
                run.give(placed);
            }
            run.close();
        }
    });
}
