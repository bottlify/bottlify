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
import { areaBox, areaOf } from '../../../win32/gdi32/regions.js';
import { PARTS, sourceDigest } from '../../../../../scripts/build-rust-bytes.mjs';
import { createGdiDrawing } from '../reference/context.js';
import { RASTER_32, RASTER_64, SOURCE_SHA256 } from './raster.bytes.js';
import { createVectorRaster } from './raster.js';

/** gdi32 over the JavaScript the crate is compared with. */
const JAVASCRIPT = { draws: createGdiDrawing };

const HIGH = 2 ** 32;
const ROOM = 65536;
const SLOT = 32768;
const SIZE = SLOT * 6;
const WIDTH = 31;
const HEIGHT = 27;
const DEST = 33;
const POINTS = 4103;
const TYPES = 13003;
const POS = 16000;
const RAW = 17001;
const PATH = SLOT;
const A = 2 * SLOT;
const B = 3 * SLOT;
const C = 4 * SLOT;
const CLIP = 5 * SLOT;
const PEN = 0x9b7131;
const BRUSH = 0x286bce;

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

/** @param {import('@bottlify/cellar').MemoryHandle} run @param {number} at */
function fixture(run, at){
    const raster = createVectorRaster(run, ROOM);
    const f = raster.layout;
    const raw = rustModule(run.memory, RASTER_32, RASTER_64);
    const draw = /** @type {(...args: number[]) => number} */ (raw.draw);
    const words = new Uint32Array(run.memory.buffer, raster.word * 4, f.VECTOR_WORDS);
    const data = new Uint8Array(run.memory.buffer, at, SIZE).fill(0x79);
    const scratch = new Uint8Array(run.memory.buffer, raster.room * 4, ROOM);
    const view = new DataView(data.buffer, at, SIZE);
    const path = new Int32Array(data.buffer, at + PATH, SLOT / 4);
    const fields = ['path', 'area', 'other', 'result', 'clip'].flatMap(name=>
        ['lo', 'hi', 'bytes', 'ready'].map(suffix=>name + '_' + suffix));
    fields.push('combine', 'advanced', 'last_error');
    assert.deepEqual(fields.map(name=>f[name]), fields.map((_, i)=>f.WORDS + i));
    assert.equal(f.VECTOR_WORDS, f.WORDS + fields.length);
    assert.equal(words[f.version], f.VECTOR_VERSION);
    const header = ['path_version', 'path_state', 'path_count', 'phase', 'start_index',
        'position_x', 'position_y'];
    assert.deepEqual(header.map(name=>f[name]), header.map((_, i)=>i));
    assert.deepEqual([f.PATH_BYTES, f.NODE_BYTES, f.REGION_BYTES, f.RECT_BYTES], [28, 12, 32, 16]);
    assert.deepEqual([f.PT_MOVE, f.PT_LINE, f.PT_CURVE, f.PT_CLOSE], [6, 2, 4, 1]);
    assert.deepEqual([f.RGN_AND, f.RGN_OR, f.RGN_XOR, f.RGN_DIFF, f.RGN_COPY], [1, 2, 3, 4, 5]);
    assert.deepEqual([f.NEED_PATH, f.NEED_AREA, f.NEED_OTHER, f.NEED_RESULT, f.NEED_CLIP],
        [-6, -7, -8, -9, -10]);
    // cold: one fixture for all programs at this address width.
    return { raster, draw, words, data, view, scratch, path, f };
}

/** @param {Side} side @param {Fields} fields @param {number} [base] */
function set({ raster, f }, fields, base = 0){
    for (const [key, value] of Object.entries(fields))
    {
        assert.ok(Object.hasOwn(f, key), key);
        raster.set(base + f[key], value);
    }
}

/** @param {Side} side @param {string} name @param {number} offset @param {number} [size] */
function bind(side, name, offset, size = SLOT){
    const at = side.data.byteOffset + offset;
    set(side, { [name + '_lo']: at >>> 0, [name + '_hi']: Math.floor(at / HIGH),
        [name + '_bytes']: size });
    if (name !== 'points' && name !== 'counts')
    {
        set(side, { [name + '_ready']: 1 });
    }
}

/** @param {Side} side @param {string} op @param {Fields} [args] @param {Fields} [bindings] */
function command(side, op, args = {}, bindings = {}){
    side.raster.clear();
    set(side, { operation: side.f[op], ...args });
    for (const [name, offset] of Object.entries(bindings))
    {
        bind(side, name, offset);
    }
}

/** @param {Side} side @param {number} [depth] */
function surface(side, depth = 32){
    const at = side.data.byteOffset + DEST;
    const pitch = Math.ceil(WIDTH * depth / 32) * 4;
    set(side, { id: 8, lo: at >>> 0, hi: Math.floor(at / HIGH), bytes: pitch * HEIGHT,
        ready: 1, columns: WIDTH, rows: HEIGHT, pitch, format: depth }, side.f.dest);
}

/** @param {Uint8Array} a @param {Uint8Array} b @param {string} where */
function compare(a, b, where){
    if (!Buffer.from(a.buffer, a.byteOffset, a.length).equals(b))
    {
        const i = a.findIndex((value, index)=>value !== b[index]);
        assert.fail(`${where} byte ${i} got ${a[i]} expected ${b[i]}`);
    }
}

/** @param {Side} side @param {number} status @param {string} where
 * @param {number} [bytes] @param {number} [room]
 * @param {Uint8Array} [before] @param {Uint8Array} [clean] */
function refuse(side, status, where, bytes = ROOM, room = side.raster.room,
    before = side.data.slice(), clean = side.scratch.slice())
{
    const { raster, draw, data, words, scratch } = side;
    const cmd = words.slice();
    assert.equal(draw(raster.word, room, bytes), status, where);
    assert.deepEqual(words, cmd, where);
    compare(data, before, where);
    compare(scratch, clean, where);
}

/**
 * Compare a full call with the same call after every bound range was withheld.
 * Include the canaries, the command and every byte of the work area on replay.
 * @param {Side} side @param {number} answer @param {string} where
 * @param {boolean} [pixels] @param {boolean} [arrays]
 */
function replay(side, answer, where, pixels = false, arrays = false){
    const { raster, f, words, data, scratch, draw } = side;
    const old = data.slice();
    const original = words.slice();
    const clean = scratch.fill(0xa6).slice();
    const room = raster.roomBytes();
    const output = raster.outputBytes();
    assert.ok(room >= 0 && room <= ROOM, where + ' scratch ' + room);
    assert.ok(output >= 0 && output <= SLOT, where + ' output ' + output);
    assert.deepEqual(words, original, where);
    compare(data, old, where);
    compare(scratch, clean, where);
    assert.equal(raster.draw(), answer | 0, where);
    const done = data.slice();
    const result = words.slice();
    const used = scratch.slice();
    compare(used.subarray(room), clean.subarray(room), where);
    words.set(original);
    data.set(old);
    scratch.set(clean);
    /** @param {number} status @param {string} why @param {number} [bytes] */
    const stop = (status, why, bytes = ROOM)=>{
        refuse(side, status, where + ' ' + why, bytes, raster.room, old, clean);
    };
    for (const name of ['path', 'area', 'other', 'clip', 'result'])
    {
        const ready = f[name + '_ready'];
        if (words[ready])
        {
            words[ready] = 0;
            stop(f['NEED_' + name.toUpperCase()], 'withheld ' + name);
            words[ready] = 1;
        }
    }
    if (arrays)
    {
        const status = words[f.operation] === f.GET_PATH ? f.NEED_DEST : f.NEED_SRC;
        words[f.inputs_ready] = 0;
        stop(status, 'withheld arrays');
        words[f.inputs_ready] = 1;
        for (const field of [f.points_bytes, f.counts_bytes])
        {
            if (words[field])
            {
                words[field]--;
                stop(status, 'short array');
                words[field]++;
            }
        }
    }
    if (pixels)
    {
        words[f.dest + f.ready] = 0;
        stop(f.NEED_DEST, 'withheld pixels');
        words[f.dest + f.ready] = 1;
    }
    if (room)
    {
        stop(f.NEED_ROOM, 'scratch', room - 1);
    }
    if (words[f.path_ready] && output > f.PATH_BYTES
        && (words[f.operation] === f.WIDEN_PATH || words[f.operation] === f.FLATTEN_PATH
            || side.path[f.path_state] === 1 && !words[f.result_ready]))
    {
        const n = words[f.path_bytes];
        words[f.path_bytes] = output - 1;
        stop(f.NEED_PATH, 'path one short');
        words[f.path_bytes] = n;
    }
    if (output && words[f.result_ready] && words[f.result_lo] !== words[f.area_lo]
        && words[f.result_lo] !== words[f.other_lo] && words[f.operation] !== f.REGION_DATA)
    {
        const n = words[f.result_bytes];
        words[f.result_bytes] = output - 1;
        stop(f.NEED_RESULT, 'result');
        words[f.result_bytes] = n;
    }
    assert.equal(draw(raster.word, raster.room, room), answer | 0, where);
    assert.deepEqual(words, result, where);
    compare(data, done, where);
    compare(scratch, used, where);
    return old;
}

/** @param {Side} side @param {Machine} machine @param {number} offset
 * @param {number[]} values */
function put(side, machine, offset, values){
    for (const [i, v] of values.entries())
    {
        machine.view.setInt32(offset + i * 4, v, true);
        side.view.setInt32(offset + i * 4, v, true);
    }
}

/** @param {Side} side @param {Machine} machine @param {number} handle
 * @param {number} at @param {string} label */
function region(side, machine, handle, at, label){
    const { bytes, fns } = machine;
    const size = Number(fns.GetRegionData.handler([handle, SLOT, A]));
    assert.ok(size >= 32 && size <= SLOT, label);
    compare(side.data.subarray(at, at + size), bytes.subarray(A, A + size), label);
    return size;
}

/** @param {Side} side @param {Machine} machine @param {string} label */
function image(side, machine, label){
    const n = WIDTH * HEIGHT * 4;
    compare(side.data.subarray(DEST, DEST + n), machine.bytes.subarray(machine.at, machine.at + n),
        label);
}

/** @param {Side} side @param {Machine} machine @param {string} label */
function position(side, machine, label){
    const { path, f } = side;
    const { dc, fns, view } = machine;
    assert.equal(fns.GetCurrentPositionEx.handler([dc, POS]), 1);
    assert.deepEqual([path[f.position_x], path[f.position_y]],
        [view.getInt32(POS, true), view.getInt32(POS + 4, true)], label);
    // The fixture uses a memory DC. Borrow its live path even between BeginPath and EndPath.
    const drawable = machine.gdi.describeDrawable(dc);
    assert.ok(drawable && 'path' in drawable);
    const recorded = /** @type {import('../../../win32/gdi32/paths.js').Path | null} */ (
        drawable.path);
    assert.equal(path[f.path_state], recorded ? recorded.open ? 1 : 2 : 0, label);
    assert.equal(path[f.path_count], recorded?.points.length ?? 0, label);
    assert.equal(path[f.phase], recorded?.restart ? 2 : recorded && !recorded.pending ? 1 : 0,
        label);
    if (recorded)
    {
        for (const [i, point] of recorded.points.entries())
        {
            const p = f.PATH_BYTES / 4 + 3 * i;
            assert.equal(path[p], point.x | 0, label);
            assert.equal(path[p + 1], point.y | 0, label);
            assert.equal(path[p + 2], recorded.types[i], label);
        }
    }
}

/** @param {Side} side @param {number} seed */
function regions(side, seed){
    const machine = painted(WIDTH, HEIGHT, JAVASCRIPT);
    const { fns, dc, bytes } = machine;
    const { f, data, words } = side;
    const pick = numbers(seed);
    const a = Number(fns.CreateRectRgn.handler([0, 0, 0, 0]));
    const out = Number(fns.CreateRectRgn.handler([0, 0, 0, 0]));
    const where = 'regions ' + seed;
    const rects = [
        { left: 7, top: 0, right: 18, bottom: 10 },
        { left: 0, top: 4, right: 7, bottom: 10 },
        { left: 0, top: 0, right: 7, bottom: 4 },
        { left: 7, top: 10, right: -9, bottom: 20 },
    ];
    const area = areaOf(rects);
    const values = rects.flatMap(piece=>Object.values(piece));
    put(side, machine, RAW, [32, 1, rects.length, 0, 0, 0, 0, 0, ...values]);
    command(side, 'AREA_OF', {}, { result: A });
    bind(side, 'area', RAW, 32 + values.length * 4);
    replay(side, 1 + area.length, 'horizontal and vertical merges');
    assert.deepEqual(Array.from({ length: 12 }, (_, i)=>side.view.getInt32(A + 4 * i, true)),
        [32, 1, 1, 16, ...Object.values(areaBox(area)), ...Object.values(area[0])]);
    words[f.area_bytes]--;
    refuse(side, 0, 'truncated RGNDATA');
    for (const matrix of [[-1.5, 0, 0, 2, 20.5, -4.5], [1, 0.5, -0.75, 1, 4, -3],
        [0, -1, 1, 0, 5, 18], [1, 1, 1, 1, 12, 0]])
    {
        const transform = new Float32Array(matrix);
        const bits = new Uint8Array(transform.buffer);
        bytes.set(bits, POINTS);
        data.set(bits, POINTS);
        const n = 32 + values.length * 4;
        const given = Number(fns.ExtCreateRegion.handler([POINTS, n, RAW]));
        assert.ok(given);
        command(side, 'IMPORT_RGN', { inputs_ready: 1 }, { result: A });
        bind(side, 'area', RAW, n);
        bind(side, 'points', POINTS, bits.length);
        const label = 'XFORM ' + matrix;
        replay(side, fns.GetRgnBox.handler([given, POS]), label, false, true);
        region(side, machine, given, A, label);
        side.view.setFloat32(POINTS + 20, NaN, true);
        refuse(side, f.BAD_RECORD, 'nonfinite transform');
    }
    command(side, 'SET_RECT_RGN', { x: 7, y: 1, end_x: -3, end_y: 21 }, { result: A });
    replay(side, fns.SetRectRgn.handler([a, 7, 1, -3, 21]), 'reversed SetRectRgn');
    region(side, machine, a, A, 'SetRectRgn');
    for (let turn = 0; turn < 8; turn++)
    {
        const name = where + ' turn ' + turn;
        const count = 3 + pick(8);
        const box = [32, 99, count, 0, 0, 0, 0, 0];
        for (let i = 0; i < count; i++)
        {
            box.push(pick(35) - 6, pick(33) - 6, pick(35), pick(33));
        }
        put(side, machine, RAW, box);
        const given = Number(fns.ExtCreateRegion.handler([0, box.length * 4, RAW]));
        assert.ok(given);
        command(side, 'IMPORT_RGN', {}, { result: A });
        bind(side, 'area', RAW, box.length * 4);
        const old = replay(side, fns.GetRgnBox.handler([given, POS]), name + ' import');
        const size = region(side, machine, given, A, name);
        old.set(bytes.subarray(A, A + size), A);
        compare(data, old, name + ' exact extent');
        assert.equal(fns.CombineRgn.handler([a, given, 0, 5]), fns.GetRgnBox.handler([given, POS]));

        const args = [pick(9) - 4, pick(9) - 4, pick(15) + 13, pick(15) + 13,
            pick(23) - 13, pick(23)];
        const [x, y, end_x, end_y, src_x, src_y] = args;
        const kind = turn % 3;
        const api = ['CreateRectRgn', 'CreateEllipticRgn', 'CreateRoundRectRgn'][kind];
        const op = ['RECT_RGN', 'ELLIPTIC_RGN', 'ROUND_RGN'][kind];
        const b = Number(fns[api].handler(args.slice(0, kind === 2 ? 6 : 4)));
        command(side, op, { x, y, end_x, end_y, src_x, src_y }, { result: B });
        replay(side, fns.GetRgnBox.handler([b, POS]), api);
        region(side, machine, b, B, api);
        for (const combine of [1, 2, 3, 4, 5])
        {
            const label = name + ' mode ' + combine;
            command(side, 'COMBINE_RGN', { combine }, { area: A, other: B, result: C });
            replay(side, fns.CombineRgn.handler([out, a, b, combine]), label);
            const length = region(side, machine, out, C, label);
            command(side, 'EQUAL_RGN', {}, { area: C, other: A });
            replay(side, fns.EqualRgn.handler([out, a]), label + ' equal');
            command(side, 'PT_IN_RGN', { x: end_x, y: end_y }, { area: C });
            replay(side, fns.PtInRegion.handler([out, end_x, end_y]), label + ' point');
            put(side, machine, POS, [end_x, y, x, end_y]);
            command(side, 'RECT_IN_RGN', { x: end_x, y, end_x: x, end_y }, { area: C });
            replay(side, fns.RectInRegion.handler([out, POS]), label + ' rect');
            command(side, 'RGN_BOX', {}, { area: C });
            bind(side, 'result', POS, 16);
            replay(side, fns.GetRgnBox.handler([out, POS]), label + ' bounds');
            compare(data.subarray(POS, POS + 16), bytes.subarray(POS, POS + 16), label);
            if (combine === 2)
            {
                for (const width of [length - 1, length])
                {
                    command(side, 'REGION_DATA', { width }, { area: C, result: CLIP });
                    const before = replay(side, fns.GetRegionData.handler([out, width, A]), label);
                    if (width === length)
                    {
                        before.set(bytes.subarray(A, A + length), CLIP);
                    }
                    compare(data, before, label + ' data');
                }
            }
        }
        command(side, 'OFFSET_RGN', { x, y }, { area: C, result: C });
        replay(side, fns.OffsetRgn.handler([out, x, y]), name + ' offset');
        region(side, machine, out, C, name);
        command(side, 'COMBINE_RGN', { combine: 3 }, { area: A, other: C, result: A });
        replay(side, fns.CombineRgn.handler([a, a, out, 3]), name + ' replace');
        region(side, machine, a, A, name);
        words[f.combine] = 9;
        refuse(side, 0, 'bad combine mode');
    }

    const rings = [1, 1, 29, 1, 29, 25, 1, 25, 6, 6, 23, 6, 23, 18, 6, 18];
    for (const mode of [1, 2])
    {
        put(side, machine, POINTS, rings);
        put(side, machine, TYPES, [4, 4]);
        const shape = Number(fns.CreatePolyPolygonRgn.handler([POINTS, TYPES, 2, mode]));
        command(side, 'POLYGON_RGN', { point_count: 8, ring_count: 2, inputs_ready: 1, mode },
            { result: A });
        bind(side, 'points', POINTS, rings.length * 4);
        bind(side, 'counts', TYPES, 8);
        replay(side, fns.GetRgnBox.handler([shape, POS]), 'poly region ' + mode, false, true);
        region(side, machine, shape, A, 'poly region');
        assert.equal(fns.PtInRegion.handler([shape, 9, 9]), mode - 1);
    }
    const edge = [0, 0, 1 << 27, 4, 0, 3];
    put(side, machine, POINTS, edge);
    command(side, 'POLYGON_RGN', { point_count: 3, mode: 1, inputs_ready: 1 }, { result: B });
    bind(side, 'points', POINTS, edge.length * 4);
    const empty = Number(fns.CreatePolygonRgn.handler([POINTS, 3, 1]));
    replay(side, fns.GetRgnBox.handler([empty, POS]), 'polygon limit', false, true);
    region(side, machine, empty, B, 'empty');
    command(side, 'SELECT_CLIP', { combine: f.RGN_COPY }, { result: CLIP });
    surface(side);
    replay(side, fns.SelectClipRgn.handler([dc, 0]), 'clear clip');
    command(side, 'EXCLUDE_CLIP', { x: 7, y: 5, end_x: 21, end_y: 21 },
        { area: CLIP, result: CLIP });
    replay(side, fns.ExcludeClipRect.handler([dc, 7, 5, 21, 21]), 'exclude hole');
    command(side, 'INTERSECT_CLIP', { x: 2, y: 3, end_x: 30, end_y: 24 },
        { area: CLIP, result: CLIP });
    replay(side, fns.IntersectClipRect.handler([dc, 2, 3, 30, 24]), 'intersect frame');
    assert.equal(fns.GetClipRgn.handler([dc, a]), 1);
    region(side, machine, a, CLIP, 'selected clip');
    data.fill(0, DEST, DEST + WIDTH * HEIGHT * 4);
    command(side, 'BIT_BLT', { width: WIDTH, height: HEIGHT, rop: 0x00ff0062 },
        { clip: CLIP });
    surface(side);
    replay(side, fns.PatBlt.handler([dc, 0, 0, WIDTH, HEIGHT, 0x00ff0062]), 'clip blit', true);
    image(side, machine, 'clip blit');
    const source = Uint8Array.from({ length: WIDTH * HEIGHT * 4 }, ()=>pick(256));
    data.set(source, DEST);
    bytes.set(source, machine.at);
    for (const [x, y] of [[5, 0], [0, 4], [3, 5], [-2, -1]])
    {
        const rop = 0xcc0020;
        const label = 'move across clip ' + [x, y];
        command(side, 'BIT_BLT', { x, y, width: WIDTH, height: HEIGHT, rop }, { clip: CLIP });
        surface(side);
        words.copyWithin(f.src, f.dest, f.dest + f.SURFACE_WORDS);
        const answer = fns.BitBlt.handler([dc, x, y, WIDTH, HEIGHT, dc, 0, 0, rop]);
        words[f.src + f.ready] = 0;
        refuse(side, f.NEED_SRC, label);
        words[f.src + f.ready] = 1;
        replay(side, answer, label, true);
        image(side, machine, label);
    }
    const brush = Number(fns.CreateSolidBrush.handler([BRUSH]));
    fns.SelectObject.handler([dc, brush]);
    const round = Number(fns.CreateRoundRectRgn.handler([1, 1, 29, 26, 11, 13]));
    command(side, 'ROUND_RGN', { x: 1, y: 1, end_x: 29, end_y: 26, src_x: 11, src_y: 13 },
        { result: B });
    replay(side, fns.GetRgnBox.handler([round, POS]), 'round');
    region(side, machine, round, B, 'round');
    for (const [op, api] of [['FILL_RGN', 'FillRgn'], ['INVERT_RGN', 'InvertRgn'],
        ['PAINT_RGN', 'PaintRgn'], ['FRAME_RGN', 'FrameRgn']])
    {
        fns.SetROP2.handler([dc, 7]);
        command(side, op, { width: -2, height: 3, rop2: 7, color: BRUSH },
            { area: B, clip: CLIP });
        surface(side);
        replay(side, fns[api].handler([dc, round, brush, -2, 3]), api, true);
        image(side, machine, api);
    }
    const far = 0x7fffffff;
    command(side, 'SET_RECT_RGN', { end_x: far, end_y: 22 }, { result: A });
    replay(side, fns.SetRectRgn.handler([a, 0, 0, far, 22]), 'last signed column');
    command(side, 'FRAME_RGN', { width: 2, height: 1, rop2: 7, color: BRUSH },
        { area: A, clip: CLIP });
    surface(side);
    replay(side, fns.FrameRgn.handler([dc, a, brush, 2, 1]), 'wrapped inner region', true);
    image(side, machine, 'wrapped inner region');
    command(side, 'SELECT_CLIP', { combine: 3 }, { area: CLIP, other: B, result: C });
    replay(side, fns.ExtSelectClipRgn.handler([dc, round, 3]), 'xor clip');
    assert.equal(fns.GetClipRgn.handler([dc, a]), 1);
    region(side, machine, a, C, 'xor clip');
    // Touching runs are invalid even with plausible bounds.
    command(side, 'FILL_RECT', { x: 1, y: 1, end_x: 30, end_y: 23, rop2: 13 }, { clip: CLIP });
    surface(side);
    const saved = data.slice(CLIP);
    for (const bad of [[2, 0xffffffff], [3, 0], [4, 0], [8, 30], [14, 21], [17, 7]])
    {
        side.view.setUint32(CLIP + bad[0] * 4, bad[1], true);
        refuse(side, f.BAD_RECORD, 'invalid clip ' + bad);
        data.set(saved, CLIP);
    }
    words[f.clip_bytes] = 32 + 4 * 16 - 1;
    refuse(side, f.NEED_CLIP, 'short clip');
    bind(side, 'clip', DEST, 32);
    refuse(side, f.BAD_RECORD, 'clip aliases pixels');
    bind(side, 'clip', CLIP);
    words[f.clip_hi] = 0xffffffff;
    refuse(side, f.BAD_RECORD, 'clip beyond memory');
}

/** @param {Side} side */
function frameLimits(side){
    const machine = painted(WIDTH, HEIGHT, JAVASCRIPT);
    const { fns, dc, at, bytes } = machine;
    const { data, view } = side;
    const color = 0xb56bce;
    const brush = Number(fns.CreateSolidBrush.handler([color]));
    const min = -0x80000000;
    const max = 0x7fffffff;
    const paintedPixel = 0xce6bb5;
    /** @param {number} handle @param {number} width @param {number} height
     * @param {number} inside @param {string} label */
    const frame = (handle, width, height, inside, label)=>{
        region(side, machine, handle, A, label);
        machine.fill(0);
        data.fill(0, DEST, DEST + WIDTH * HEIGHT * 4);
        command(side, 'FRAME_RGN', { width, height, rop2: 13, color }, { area: A });
        surface(side);
        const answer = Number(fns.FrameRgn.handler([dc, handle, brush, width, height]));
        assert.equal(answer, 1, label);
        assert.equal(machine.pixel(5, 5), inside, label);
        const before = replay(side, answer, label, true);
        before.set(bytes.subarray(at, at + WIDTH * HEIGHT * 4), DEST);
        compare(data, before, label);
        assert.equal(view.getUint32(DEST + (5 * WIDTH + 5) * 4, true), inside, label);
    };
    // The last column is the expected pixel at (5, 5). A translated
    // rectangle that wraps just one end is discarded by bandsOf.
    for (const [x, y, end_x, end_y, width, height, inside] of [
        [0, 0, max, 12, 1, 1, paintedPixel],
        [0, 0, 12, max, 1, 1, paintedPixel],
        [min, 0, 12, 12, -1, 1, paintedPixel],
        [0, min, 12, 12, 1, -1, paintedPixel],
        [min, 0, 12, 12, min, 1, paintedPixel],
        [0, min, 12, 12, 1, min, paintedPixel],
        [0, 0, max - 1, 12, 1, 1, 0],
        [0, min + 1, 12, 12, 1, 1, 0],
    ])
    {
        const box = [x, y, end_x, end_y];
        const label = 'FrameRgn ' + [...box, width, height];
        const handle = Number(fns.CreateRectRgn.handler(box));
        command(side, 'RECT_RGN', { x, y, end_x, end_y }, { result: A });
        replay(side, fns.GetRgnBox.handler([handle, POS]), label);
        frame(handle, width, height, inside, label);
    }
    // Both endpoints can wrap together. These two runs exchange places.
    for (const [x, y] of [[min, 0], [0, min]])
    {
        const label = 'FrameRgn exchanged runs ' + [x, y];
        const near = Number(fns.CreateRectRgn.handler([0, 0, 12, 12]));
        const far = Number(fns.CreateRectRgn.handler([x, y, x + 12, y + 12]));
        command(side, 'RECT_RGN', { end_x: 12, end_y: 12 }, { result: A });
        replay(side, fns.GetRgnBox.handler([near, POS]), label);
        command(side, 'RECT_RGN', { x, y, end_x: x + 12, end_y: y + 12 }, { result: B });
        replay(side, fns.GetRgnBox.handler([far, POS]), label);
        command(side, 'COMBINE_RGN', { combine: 2 }, { area: A, other: B, result: A });
        replay(side, fns.CombineRgn.handler([near, near, far, 2]), label);
        frame(near, x || 1, y || 1, 0, label);
    }
}

/** @param {Side} side @param {Machine} machine @param {string} where */
function readPath(side, machine, where){
    const { fns, dc, bytes, view } = machine;
    const { f, data, path } = side;
    const n = Number(fns.GetPath.handler([dc, 0, 0, 0]));
    assert.ok(n > 1 && n <= 1000, where);
    command(side, 'GET_PATH', {}, { path: PATH });
    replay(side, n, where + ' count');
    assert.equal(path[f.path_count], n);
    for (const count of [1, n])
    {
        command(side, 'GET_PATH', { point_count: count, inputs_ready: 1 }, { path: PATH });
        bind(side, 'points', POINTS, n * 8);
        bind(side, 'counts', TYPES, n);
        const answer = Number(fns.GetPath.handler([dc, POINTS, TYPES, count]));
        const before = replay(side, answer, where + ' get ' + count, false, count === n);
        assert.equal(side.words[f.last_error], count === n ? 0 : 87);
        if (count === n)
        {
            before.set(bytes.subarray(POINTS, POINTS + n * 8), POINTS);
            before.set(bytes.subarray(TYPES, TYPES + n), TYPES);
            for (let i = 0; i < n; i++)
            {
                const at = f.PATH_BYTES / 4 + 3 * i;
                assert.deepEqual([...path.subarray(at, at + 3)], [
                    view.getInt32(POINTS + i * 8, true), view.getInt32(POINTS + i * 8 + 4, true),
                    bytes[TYPES + i]], where + ' node ' + i);
            }
        }
        compare(data, before, where + ' get');
    }
    bind(side, 'counts', POINTS, n);
    const before = replay(side, fns.GetPath.handler([dc, POINTS, POINTS, n]),
        where + ' overlapping outputs', false, true);
    before.set(bytes.subarray(POINTS, POINTS + n * 8), POINTS);
    compare(data, before, where + ' types last');
}

/** @param {Side} side @param {number} seed */
function paths(side, seed){
    const machine = painted(WIDTH, HEIGHT, JAVASCRIPT);
    const { fns, dc, bytes, errors } = machine;
    const { f, path, words, data, raster } = side;
    const pick = numbers(seed);
    const label = 'paths ' + seed;
    const mode = seed % 2 + 1;
    const rop2 = mode === 1 ? 7 : 13;
    let penWidth = 1;
    fns.SetPolyFillMode.handler([dc, mode]);
    fns.SetArcDirection.handler([dc, mode]);
    fns.SetROP2.handler([dc, rop2]);
    fns.SelectObject.handler([dc, fns.CreateSolidBrush.handler([BRUSH])]);
    fns.SelectObject.handler([dc, fns.CreatePen.handler([0, penWidth, PEN])]);
    const initial = Uint8Array.from({ length: WIDTH * HEIGHT * 4 }, ()=>pick(256));
    bytes.set(initial, machine.at);
    data.set(initial, DEST);
    command(side, 'INIT_PATH', {}, { path: PATH });
    replay(side, 1, 'init');
    assert.equal(path[f.path_version], f.PATH_VERSION);
    const regionHandle = Number(fns.CreateRectRgn.handler([0, 0, 0, 0]));
    let clipped = false;
    /**
     * @param {string} op @param {string} api @param {number[]} [args]
     * @param {number[]} [points] @param {number[]} [extra]
     * @param {Fields} [change] @param {Fields} [bindings]
     * @returns {number}
     */
    const step = (op, api, args = [], points = [], extra = [], change = {}, bindings = {})=>{
        const where = label + ' ' + api + ' ' + JSON.stringify([args, points, extra]);
        const [x = 0, y = 0, end_x = 0, end_y = 0, src_x = 0, src_y = 0,
            src_width = 0, src_height = 0] = args;
        const drawing = ['FILL_PATH', 'STROKE_AND_FILL_PATH', 'STROKE_PATH'].includes(op)
            ? path[f.path_state] === 2 : path[f.path_state] !== 1
                && ['POLY_BEZIER', 'POLY_BEZIER_TO', 'POLY_DRAW', 'LINE_TO',
                    'RECTANGLE'].includes(op);
        command(side, op, { x, y, end_x, end_y, src_x, src_y, src_width, src_height, mode,
            pen_color: PEN, pen_width: penWidth, rop2, color: BRUSH, inputs_ready: 1,
            point_count: points.length / 2, ...change }, { path: PATH, ...bindings });
        if (drawing)
        {
            surface(side);
            if (clipped)
            {
                bind(side, 'clip', CLIP);
            }
        }
        let given = args;
        if (points.length)
        {
            put(side, machine, POINTS, points);
            bind(side, 'points', POINTS, points.length * 4);
            given = [POINTS, points.length / 2];
            if (op === 'POLY_DRAW')
            {
                data.set(extra, TYPES);
                bytes.set(extra, TYPES);
                bind(side, 'counts', TYPES, extra.length);
                given = [POINTS, TYPES, extra.length];
            }
            else if (extra.length)
            {
                put(side, machine, TYPES, extra);
                bind(side, 'counts', TYPES, extra.length * 4);
                set(side, { ring_count: extra.length });
                given = [POINTS, TYPES, extra.length];
            }
        }
        if (op === 'ANGLE_ARC')
        {
            set(side, { src_x: args[3], src_y: args[4] });
        }
        const start = errors.length;
        const result = Number(fns[api].handler([dc, ...given]));
        const answer = op === 'PATH_TO_REGION' ? Number(result !== 0) : result;
        const before = replay(side, answer, where, drawing && (answer !== 0 || op === 'POLY_DRAW'),
            points.length > 0 && (answer !== 0 || op === 'POLY_DRAW'));
        assert.deepEqual(errors.slice(start), words[f.last_error] ? [words[f.last_error]] : [],
            where);
        image(side, machine, where);
        position(side, machine, where);
        if (op === 'MOVE_TO' && args[2])
        {
            compare(data.subarray(C, C + 8), bytes.subarray(args[2], args[2] + 8), where);
        }
        if (op === 'PATH_TO_REGION' && result)
        {
            region(side, machine, result, C, where);
        }
        if (op === 'SELECT_CLIP_PATH' && answer)
        {
            assert.equal(fns.GetClipRgn.handler([dc, regionHandle]), 1);
            region(side, machine, regionHandle, CLIP, where);
            clipped = true;
        }
        if (op === 'GET_PATH' || (!answer && op !== 'POLY_DRAW' && op !== 'PATH_TO_REGION'))
        {
            compare(data, before, where + ' refusal');
        }
        return result;
    };
    const begin = ()=>step('BEGIN_PATH', 'BeginPath');
    const end = ()=>step('END_PATH', 'EndPath');
    const close = ()=>step('CLOSE_FIGURE', 'CloseFigure');
    const read = ()=>readPath(side, machine, label);
    /** @param {number} x @param {number} y */
    const move = (x, y)=>step('MOVE_TO', 'MoveToEx', [x, y, RAW], [], [], {}, { result: C });
    /** @param {number} x @param {number} y */
    const line = (x, y)=>step('LINE_TO', 'LineTo', [x, y]);
    const bezier = [1, 21, 1, -3, 21, 3, 29, 19];
    const rings = [1, 1, 28, 1, 28, 24, 1, 24, 8, 7, 23, 7, 23, 18, 8, 18];
    const mixed = [2, 4, 17, 3, 21, 4, 27, 21, 11, 20, 2, 16];
    const types = [6, 2, 4, 4, 5, 2];
    end();
    close();
    step('GET_PATH', 'GetPath', [0, 0, 0]);
    step('FILL_PATH', 'FillPath');
    begin();
    close();
    step('FLATTEN_PATH', 'FlattenPath');
    step('ABORT_PATH', 'AbortPath');
    begin();
    end();
    step('PATH_TO_REGION', 'PathToRegion');
    assert.equal(path[f.path_state], 0);
    begin();
    put(side, machine, POINTS, mixed);
    data.set(types, TYPES);
    command(side, 'POLY_DRAW', { point_count: types.length, inputs_ready: 1 });
    bind(side, 'path', PATH, f.PATH_BYTES);
    bind(side, 'points', POINTS, mixed.length * 4);
    bind(side, 'counts', TYPES, types.length);
    assert.equal(raster.outputBytes(), f.PATH_BYTES + 7 * f.NODE_BYTES);
    refuse(side, f.NEED_PATH, 'restart within a single call, header only');
    step('POLY_DRAW', 'PolyDraw', [], mixed, types);
    end();
    read();
    begin();
    step('RECTANGLE', 'Rectangle', [6, 6, 6, 9]);
    assert.equal(path[f.path_count], 0);
    assert.ok(fns.SetGraphicsMode.handler([dc, 2]));
    step('RECTANGLE', 'Rectangle', [6, 6, 6, 9], [], [], { advanced: 1 });
    end();
    read();
    assert.ok(fns.SetGraphicsMode.handler([dc, 1]));
    step('ABORT_PATH', 'AbortPath');
    move(2, 5);
    begin();
    line(12, 4);
    line(13, 17);
    close();
    close();
    line(27, 18);
    step('POLY_BEZIER_TO', 'PolyBezierTo', [], bezier.slice(2));
    step('POLY_DRAW', 'PolyDraw', [], mixed, types);
    step('POLY_DRAW', 'PolyDraw', [], [11, 9, 6, 6], [3, 7]);
    line(19, 9);
    step('POLY_POLYLINE', 'PolyPolyline', [], rings, [4, 4]);
    step('POLYLINE_TO', 'PolylineTo', [], [1, 2, 3, 4]);
    step('POLYLINE', 'Polyline', [], [2, 3, 2, 8]);
    step('POLYGON', 'Polygon', [], rings.slice(0, 8));
    step('POLY_POLYGON', 'PolyPolygon', [], rings, [4, 4]);
    step('POLY_BEZIER', 'PolyBezier', [], bezier);
    step('RECTANGLE', 'Rectangle', [24, 18, 4, 7]);
    step('ELLIPSE', 'Ellipse', [5, 2, 26, 21]);
    step('ROUND_RECT', 'RoundRect', [1, 2, 24, 24, -9, 7]);
    const radial = [3, 3, 24, 24, 23, 13, 13, 3];
    for (const [op, api] of [['ARC', 'Arc'], ['ARC_TO', 'ArcTo'], ['CHORD', 'Chord'],
        ['PIE', 'Pie']])
    {
        step(op, api, radial);
    }
    step('ANGLE_ARC', 'AngleArc', [11, 13, 7, 0, 0x43340000]);
    end();
    read();
    command(side, 'COPY_PATH', {}, { path: PATH, result: B });
    replay(side, 1, 'copy path');
    const size = f.PATH_BYTES + path[f.path_count] * f.NODE_BYTES;
    compare(data.subarray(B, B + size), data.subarray(PATH, PATH + size), 'save');
    step('FLATTEN_PATH', 'FlattenPath');
    read();
    step('STROKE_AND_FILL_PATH', 'StrokeAndFillPath');
    assert.equal(path[f.path_state], 0);

    begin();
    step('POLY_POLYGON', 'PolyPolygon', [], rings, [4, 4]);
    end();
    step('SELECT_CLIP_PATH', 'SelectClipPath', [6], [], [], { combine: 6 });
    step('SELECT_CLIP_PATH', 'SelectClipPath', [5], [], [], { combine: 5 }, { result: CLIP });
    step('RECTANGLE', 'Rectangle', [0, 0, 31, 27]);
    begin();
    step('ELLIPSE', 'Ellipse', [2, 2, 27, 25]);
    end();
    step('SELECT_CLIP_PATH', 'SelectClipPath', [3], [], [], { combine: 3 },
        { area: CLIP, result: CLIP });
    line(14, 14);
    step('POLY_BEZIER', 'PolyBezier', [], bezier);
    step('POLY_BEZIER_TO', 'PolyBezierTo', [], bezier.slice(2));
    step('POLY_DRAW', 'PolyDraw', [], mixed, types);
    step('POLY_DRAW', 'PolyDraw', [], [4, 3, 3, 6, 4, 9], [6, 2, 4]);
    step('POLY_BEZIER', 'PolyBezier', [], bezier.slice(2));
    penWidth = 3;
    fns.SelectObject.handler([dc, fns.CreatePen.handler([0, penWidth, PEN])]);
    begin();
    move(8, 8);
    line(15, 8);
    line(15, 15);
    end();
    step('WIDEN_PATH', 'WidenPath');
    read();
    step('FILL_PATH', 'FillPath');

    for (let turn = 0; turn < 8; turn++)
    {
        begin();
        move(pick(11), pick(17));
        const range = turn % 4 === 0 ? 21 : 38;
        for (let i = 0; i < 4; i++)
        {
            if (pick(3) === 0)
            {
                close();
            }
            if (pick(2))
            {
                line(pick(range) - 4, pick(range) - 4);
            }
            else
            {
                step('POLY_BEZIER_TO', 'PolyBezierTo', [], Array.from({ length: 6 },
                    ()=>pick(range) - 4));
            }
        }
        end();
        read();
        if (turn % 4 === 0)
        {
            step('PATH_TO_REGION', 'PathToRegion', [], [], [], {}, { result: C });
        }
        else
        {
            const index = turn % 4 - 1;
            step(['FILL_PATH', 'STROKE_PATH', 'STROKE_AND_FILL_PATH'][index],
                ['FillPath', 'StrokePath', 'StrokeAndFillPath'][index]);
        }
    }

    begin();
    line(3, 5);
    const before = path.slice();
    put(side, machine, POINTS, bezier.slice(2));
    command(side, 'POLY_BEZIER_TO', { point_count: 3, inputs_ready: 1 }, { path: PATH });
    bind(side, 'points', POINTS, 24);
    const need = raster.outputBytes();
    assert.equal(need, f.PATH_BYTES + 5 * f.NODE_BYTES);
    words[f.path_bytes] = need - 1;
    refuse(side, f.NEED_PATH, 'path one short');
    words[f.path_bytes] = SLOT;
    for (const [field, value] of [[f.path_version, 0], [f.path_count, -1], [f.phase, 3],
        [f.path_state, 8], [f.start_index, 1], [f.PATH_BYTES / 4 + 2, 2],
        [f.PATH_BYTES / 4 + 5, 4]])
    {
        path[field] = value;
        refuse(side, f.BAD_RECORD, 'malformed path ' + field);
        path.set(before);
    }
    refuse(side, f.BAD_RECORD, 'path in scratch', ROOM, (data.byteOffset + PATH) / 4);
    bind(side, 'points', PATH + 4, 24);
    refuse(side, f.BAD_RECORD, 'points in path');
    bind(side, 'points', POINTS, 24);
    step('POLY_BEZIER_TO', 'PolyBezierTo', [], bezier.slice(2));
    end();
    read();

    const limit = 1 << 27;
    /** @param {boolean} empty @param {string} note */
    const consume = (empty, note)=>{
        end();
        data.fill(0x87, C, C + SLOT);
        if (empty)
        {
            command(side, 'PATH_TO_REGION', { mode }, { path: PATH, result: C });
            assert.equal(raster.outputBytes(), 32, note);
            assert.equal(raster.roomBytes(), 32, note);
        }
        const handle = step('PATH_TO_REGION', 'PathToRegion', [], [], [], {}, { result: C });
        assert.ok(handle, note);
        const length = Number(fns.GetRegionData.handler([handle, 0, 0]));
        assert.equal(length === 32, empty, note);
        assert.equal(path[f.path_state], 0, note);
        assert.ok(data.subarray(C + length, C + SLOT).every(byte=>byte === 0x87), note);
        if (empty)
        {
            const header = Array.from({ length: 8 }, (_, i)=>side.view.getInt32(C + i * 4, true));
            assert.deepEqual(header, [32, 1, 0, 0, 0, 0, 0, 0], note);
        }
    };
    for (const sign of [1, -1])
    {
        const edge = sign * limit;
        begin();
        move(0, 0);
        line(10, edge);
        line(20, 0);
        consume(true, 'vertical limit ' + edge);

        // Only the implicit closing edge has an out-of-range non-horizontal end.
        begin();
        step('RECTANGLE', 'Rectangle', [1, 1, 9, 9]);
        move(0, 0);
        line(0, 5);
        line(edge, 5);
        consume(true, 'closing edge invalidates all figures ' + edge);

        // No edge of this separate figure contributes to the vertical range.
        begin();
        move(0, edge);
        line(edge, edge);
        step('RECTANGLE', 'Rectangle', [1, 1, 9, 9]);
        consume(false, 'horizontal figure ' + edge);

        begin();
        move(0, edge - sign);
        line(12, edge - sign * 6);
        line(0, edge - sign * 6);
        consume(false, 'inside vertical limit ' + edge);
    }

    // Test the rounded curve samples. A control on the limit can still give
    // an entirely legal polygon. A curve crossing it empties the region.
    for (const reach of [limit, limit + 20])
    {
        begin();
        move(limit - 12, 0);
        step('POLY_BEZIER_TO', 'PolyBezierTo', [], [reach, 1, reach, 7, limit - 12, 8]);
        line(limit - 20, 8);
        consume(reach > limit, 'curve limit ' + reach);
    }
    const prior = data.slice(CLIP);
    for (const combine of [f.RGN_OR, f.RGN_COPY])
    {
        begin();
        move(0, 0);
        line(10, -limit);
        line(20, 0);
        end();
        const answer = step('SELECT_CLIP_PATH', 'SelectClipPath', [combine], [], [], { combine },
            { area: CLIP, result: CLIP });
        assert.equal(answer, 1);
        if (combine === f.RGN_OR)
        {
            compare(data.subarray(CLIP), prior, 'union with empty path region');
        }
        else
        {
            assert.equal(side.view.getUint32(CLIP + 8, true), 0);
        }
    }
    step('RECTANGLE', 'Rectangle', [0, 0, WIDTH, HEIGHT]);
}

/** @param {Side} side @param {number} depth */
function paints(side, depth){
    const machine = painted(1, 1, JAVASCRIPT);
    const { fns, bytes } = machine;
    const { dc, at } = machine.section(WIDTH, HEIGHT, { bitCount: depth });
    const { data, f, words } = side;
    const pick = numbers(0xc03300 + depth);
    const size = Math.ceil(WIDTH * depth / 32) * 4 * HEIGHT;
    /** @param {string} name */
    const check = name=>{
        compare(data.subarray(DEST, DEST + size), bytes.subarray(at, at + size), name);
    };
    data.fill(0, DEST, DEST + size);
    command(side, 'RECT_RGN', { end_x: WIDTH, end_y: HEIGHT }, { result: A });
    replay(side, 2, 'whole');
    command(side, 'EXCLUDE_CLIP', { x: 10, y: 0, end_x: 12, end_y: HEIGHT },
        { area: A, result: CLIP });
    replay(side, fns.ExcludeClipRect.handler([dc, 10, 0, 12, HEIGHT]), 'disconnect');
    const brush = Number(fns.CreateHatchBrush.handler([5, BRUSH]));
    fns.SelectObject.handler([dc, brush]);
    fns.SetBkMode.handler([dc, 1]);
    fns.SetROP2.handler([dc, 7]);
    for (const [x, y, flood_color, mode] of [[11, 3, 0, 1], [1, 5, 0xffffff, 1],
        [0, 0, 0, 1], [23, 8, BRUSH, 0], [1, 5, 0, 0], [2, 2, 0, 7]])
    {
        const label = 'flood ' + [depth, x, y, mode];
        command(side, 'FLOOD_FILL', { x, y, flood_color, mode, color: BRUSH,
            brush: 2, hatch: 5, rop2: 7 }, { clip: CLIP });
        surface(side, depth);
        const answer = Number(fns.ExtFloodFill.handler([dc, x, y, flood_color, mode]));
        const before = replay(side, answer, label, mode <= 1);
        if (!answer)
        {
            compare(data, before, label);
        }
        check(label);
    }
    for (const mode of [0, 1, 2])
    {
        for (let turn = 0; turn < 4; turn++)
        {
            const label = 'gradient ' + [depth, mode, turn];
            const vertices = [-4, 0, pick(HIGH), pick(HIGH), 28, 1, pick(HIGH), pick(HIGH),
                32, 29, pick(HIGH), pick(HIGH), 2, 24, pick(HIGH), pick(HIGH)];
            const mesh = mode === 2 ? [0, 1, 2, 0, 2, 3] : [0, 2, 3, 1];
            if (turn % 2)
            {
                mesh.reverse();
            }
            put(side, machine, POINTS, vertices);
            put(side, machine, TYPES, mesh);
            command(side, 'GRADIENT_FILL', { mode, inputs_ready: 1, point_count: 7, ring_count: 2 },
                { clip: CLIP });
            bind(side, 'points', POINTS, vertices.length * 4);
            bind(side, 'counts', TYPES, mesh.length * 4);
            surface(side, depth);
            const args = [dc, POINTS, 7, TYPES, 2, mode];
            replay(side, fns.GdiGradientFill.handler(args), label, true, true);
            check(label);
            mesh[mesh.length - 1] = 7;
            put(side, machine, TYPES, mesh);
            assert.equal(fns.GdiGradientFill.handler(args), 0);
            refuse(side, 0, 'bad final mesh index');
            if (mode === 2)
            {
                put(side, machine, TYPES, [0, 1, 2, 1, 2, 2]);
                assert.equal(fns.GdiGradientFill.handler(args), 0);
                refuse(side, 0, 'flat final triangle');
            }
        }
    }
    words[f.counts_hi] = 0xffffffff;
    refuse(side, f.BAD_RECORD, 'mesh past memory');
    if (depth !== 32)
    {
        return;
    }
    // A clipped device copy must also skip the direct memory.copy path.
    const picture = Uint8Array.from({ length: size }, ()=>pick(256));
    data.set(picture, POINTS);
    bytes.set(picture, POINTS);
    put(side, machine, TYPES, [40, WIDTH, -HEIGHT, 0x200001, 0, size, 0, 0, 0, 0]);
    command(side, 'SET_DIBITS_TO_DEVICE', { width: WIDTH, height: HEIGHT, scan_lines: HEIGHT },
        { clip: CLIP });
    surface(side);
    const source = data.byteOffset + POINTS;
    set(side, { id: 33, lo: source >>> 0, hi: Math.floor(source / HIGH), bytes: size,
        columns: WIDTH, rows: -HEIGHT, ready: 1, format: 32 }, f.src);
    const answer = fns.SetDIBitsToDevice.handler([dc, 0, 0, WIDTH, HEIGHT, 0, 0, 0, HEIGHT,
        POINTS, TYPES, 0]);
    assert.equal(answer, HEIGHT);
    words[f.src + f.ready] = 0;
    refuse(side, f.NEED_SRC, 'device copy withheld');
    words[f.src + f.ready] = 1;
    replay(side, answer, 'device copy', true);
    check('clipped device copy');
}

for (const wide of [false, true])
{
    test(`GDI regions and paths in shared memory${wide ? 64 : 32}`, async()=>{
        assert.equal(SOURCE_SHA256, sourceDigest(PARTS.raster));
        const run = await createMemory({ memory: { hot: 32 << 20, reserve: wide ? HIGH : 0 },
            threads: 2, small: 1 << 16 });
        assert.equal(run.address, wide ? 'i64' : 'i32');
        const low = run.place(SIZE, { name: 'vector' });
        const placed = wide ? run.place(HIGH, { reaching: true, name: 'vector' }) : 0;
        const at = low + (wide ? HIGH : 0);
        if (wide)
        {
            run.reach(placed, at - placed, at - placed + SIZE);
        }
        const guard = new Uint8Array(run.memory.buffer, low, SIZE).fill(0xa9);
        const side = fixture(run, at);
        try
        {
            regions(side, 0x27bacc);
            frameLimits(side);
            paths(side, 0x9aca10);
            paths(side, 0x9aca11);
            paints(side, 32);
            paints(side, 16);
            if (wide)
            {
                assert.ok(guard.every(value=>value === 0xa9));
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
