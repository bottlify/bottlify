/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rustModule } from '../../../../system/rust-module.js';
import { createMemory } from '@bottlify/cellar';
import { PARTS, sourceDigest } from '../../../../../scripts/build-rust-bytes.mjs';
import { alphaBlend, bitBlt, sourceConversion, stretchBlt, transparentBlt } from '../reference/blit.js';
import { painted as gdiMachine } from '../../../win32/gdi32/fixtures.test.js';
import { createPattern } from '../reference/brush.js';
import { createSurface, MONOCHROME, RGB_555, RGB_565 } from '../surface.js';
import { PATCOPY, SRCCOPY, SRCINVERT } from '../reference/rop.js';
import { RASTER_32, RASTER_64, SOURCE_SHA256 } from './raster.bytes.js';
import { createRaster } from './raster.js';

const HIGH = 2 ** 32;
const ROOM = 1024;
const SLOT = 2560;
const PROGRAMS = 64;
const TURNS = 80;

/** @typedef {ReturnType<typeof fixture>} Raster */
/** @typedef {import('@bottlify/cellar').MemoryHandle} Run */

/** Only the gate needs unrestricted access to the ABI for malformed records.
 * @param {Run} run */
function fixture(run){
    const raster = createRaster(run, ROOM);
    const { word, layout: f } = raster;
    const cache = run.place(f.MATCH_BYTES * 2 + 16, { name: 'raster' });
    const guard = new Uint32Array(run.memory.buffer, cache, f.MATCH_BYTES / 2 + 4).fill(0x7394);
    const matches = guard.subarray(2, -2);
    const words = new Uint32Array(run.memory.buffer, word * 4, f.WORDS);
    const exports = rustModule(run.memory, RASTER_32, RASTER_64);
    const kernel = /** @type {Record<string, (...args: number[]) => number>} */ (exports);
    return {
        ...raster, words, kernel, matches,
        dispose(){
            raster.dispose();
            assert.deepEqual([...guard.slice(0, 2), ...guard.slice(-2)], Array(4).fill(0x7394));
            run.give(cache);
        },
    };
}
/** @typedef {(below: number) => number} Pick */
/** @typedef {Record<string, number>} Fields */
/** @typedef {ReturnType<typeof program>} Program */

/** @param {number} seed @returns {Pick} */
function numbers(seed){
    return below=>{
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor(seed / HIGH * below);
    };
}

test('raster bytes match the source and import only the shared memory and bases', ()=>{
    assert.equal(SOURCE_SHA256, sourceDigest(PARTS.raster));
    for (const bytes of [RASTER_32, RASTER_64])
    {
        const module = new WebAssembly.Module(/** @type {BufferSource} */ (bytes));
        assert.deepEqual(WebAssembly.Module.imports(module).map(entry=>entry.name),
            ['memory', '__memory_base', '__table_base']);
    }
});

/** @param {Raster} raster @param {boolean} wide */
function checkLayout({ layout: f, words, kernel }, wide){
    assert.equal(f.ADDRESS_BYTES, wide ? 8 : 4);
    assert.equal(words[f.version], f.VERSION);
    const surface = ['id', 'lo', 'hi', 'bytes', 'ready', 'columns', 'rows', 'pitch', 'bottom_up',
        'format', 'palette_lo', 'palette_hi', 'entries', 'view', 'matches'];
    const command = ['version', 'operation', 'x', 'y', 'width', 'height', 'src_x', 'src_y',
        'src_width', 'src_height', 'clipped', 'left', 'top', 'right', 'bottom', 'rop', 'mode',
        'constant_alpha', 'per_pixel', 'key', 'brush', 'color', 'hatch', 'origin_x', 'origin_y',
        'opaque', 'background', 'text', 'src_background'];
    assert.equal(f.SURFACE_WORDS, surface.length);
    const indices = command.map(name=>f[name]);
    for (const base of [f.src, f.dest])
    {
        for (const name of surface)
        {
            assert.equal(kernel[name](base), base + f[name]);
            indices.push(base + f[name]);
        }
    }
    assert.deepEqual(indices.sort((a, b)=>a - b), Array.from(words.keys()));
    assert.deepEqual([f.BIT_BLT, f.STRETCH_BLT, f.ALPHA_BLEND, f.TRANSPARENT_BLT],
        [76, 77, 114, 116]);
    assert.deepEqual([f.BAD_RECORD, f.UNSUPPORTED, f.NEED_SRC, f.NEED_DEST, f.NEED_ROOM],
        [-1, -2, -3, -4, -5]);
}

/** @param {Raster} raster @param {number} base @param {Fields} fields */
function set({ words, layout }, base, fields){
    for (const [name, value] of Object.entries(fields))
    {
        assert.ok(Object.hasOwn(layout, name), name);
        words[base + layout[name]] = value;
    }
}

/**
 * The two slots have canaries on both sides, a pitched bitmap and the palette well past it.
 * @param {Raster} raster @param {Uint8Array} actual @param {Uint8Array} expected
 * @param {Pick} pick @param {number} format @param {number} slot
 */
function image(raster, actual, expected, pick, format, slot){
    const f = raster.layout;
    const mono = format === f.MONO_DDB;
    const depth = mono ? 1 : format === f.RGB_565 ? 16 : format;
    const width = 13 + pick(4);
    const height = 9 + pick(5);
    const pitch = Math.ceil(width * depth / 8) + pick(8);
    const offset = 16 + pick(4);
    const bytes = expected.subarray(slot, slot + SLOT);
    const paletteAt = slot + 1280;
    const palette = mono ? [...MONOCHROME] : depth > 8 ? undefined
        : Array.from(new Uint32Array(expected.buffer, paletteAt, 1 << depth));
    const surface = createSurface({ width, height, pitch, bitCount: depth, offset, mono,
        palette, topDown: pick(2) === 0, bytes, format: format === f.RGB_565 ? RGB_565 : RGB_555 });
    const address = actual.byteOffset + slot + offset;
    const colors = actual.byteOffset + paletteAt;
    const cache = raster.matches.byteOffset + (slot === 0 ? 0 : f.MATCH_BYTES);
    const fields = { id: slot + 7, view: slot + 7,
        lo: address >>> 0, hi: Math.floor(address / HIGH),
        matches: !mono && depth <= 8 ? cache / 4 : 0,
        bytes: pitch * height, ready: 1, columns: width, rows: height, pitch,
        bottom_up: Number(!surface.topDown), format, palette_lo: colors >>> 0,
        palette_hi: Math.floor(colors / HIGH), entries: mono ? 0 : palette?.length ?? 0 };
    return { surface, fields };
}

/** @param {Raster} raster @param {Uint8Array} actual @param {Pick} pick
 * @param {number} to @param {number} from */
function program(raster, actual, pick, to, from){
    raster.matches.fill(0);
    for (let i = 0; i < actual.length; i++)
    {
        actual[i] = pick(256);
    }
    const expected = actual.slice();
    const images = [image(raster, actual, expected, pick, to, 0),
        image(raster, actual, expected, pick, from, SLOT)];
    return { actual, expected, raster, images };
}

/**
 * Run the layer's real surface, brush, conversion and blit code over the other copy.
 * Source -1 is an absent HDC, source 0 the destination itself.
 * @param {Program} side @param {Fields} a @param {number} source
 */
function reference({ images, raster }, a, source){
    const f = raster.layout;
    const dest = images[0].surface;
    const src = images[source]?.surface;
    const colors = { textColor: a.text, bkColor: a.background, srcBkColor: a.src_background };
    const convert = src && sourceConversion({ dest, src, ...colors });
    const pattern = createPattern({ dest, ...colors, mono: dest.mono, bkMode: a.opaque ? 2 : 1,
        origin: { x: a.origin_x, y: a.origin_y },
        attributes: { style: a.brush, color: a.color, hatch: a.hatch } });
    const { x, y, width, height, left, top, right, bottom, mode, rop, key } = a;
    const options = { dest, src, x, y, width, height, mode, rop, key, pattern, convert,
        clip: a.clipped ? { left, top, right, bottom } : undefined,
        srcX: a.src_x, srcY: a.src_y, srcWidth: a.src_width, srcHeight: a.src_height,
        constantAlpha: a.constant_alpha, perPixel: a.per_pixel === 1 };
    switch (a.operation)
    {
        case f.BIT_BLT: return bitBlt(options);
        case f.STRETCH_BLT: return stretchBlt(options);
        case f.ALPHA_BLEND: return alphaBlend(options);
        case f.TRANSPARENT_BLT: return transparentBlt(options);
        default: throw new Error('missing reference');
    }
}

/** @param {Uint8Array} actual @param {Uint8Array} expected @param {string} where */
function compare(actual, expected, where){
    if (!Buffer.from(actual.buffer, actual.byteOffset, actual.length).equals(expected))
    {
        const at = actual.findIndex((value, i)=>value !== expected[i]);
        assert.fail(`${where} byte ${at} got ${actual[at]}, expected ${expected[at]}`);
    }
}

/** @param {Program} side @param {Fields} args @param {number} source @param {string} where */
function step(side, args, source, where){
    const { raster, actual, expected, images } = side;
    const { words, layout: f, kernel, word, room } = raster;
    const scratch = new Uint8Array(actual.buffer, room * 4, ROOM);
    const before = actual.slice();
    const a = { ...defaults(f), ...args };
    words.fill(0);
    set(raster, 0, { version: f.VERSION, ...a });
    set(raster, f.dest, images[0].fields);
    if (source !== -1)
    {
        set(raster, f.src, images[source].fields);
    }
    const command = words.slice();
    const answer = Number(reference(side, a, source));
    const indexed = words[f.dest + f.entries] || words[f.src + f.entries];
    const original = indexed ? raster.matches.slice() : null;
    const required = raster.roomBytes();
    if (original)
    {
        assert.deepEqual(raster.matches, original, where);
    }
    assert.ok(required >= 0 && required <= ROOM, where);
    assert.equal(raster.draw(), answer, where);
    compare(actual, expected, where);
    assert.deepEqual(words, command, where);
    const painted = !Buffer.from(before).equals(actual);
    if (!answer)
    {
        assert.equal(painted, false, where);
    }

    const after = original ? raster.matches.slice() : null;
    if (original)
    {
        raster.matches.set(original);
    }
    // Repeat the same call, now withholding both bitmaps and then the last byte of scratch.
    actual.set(before);
    scratch.fill(0xad);
    const clean = scratch.slice();
    const held = [f.src, f.dest];
    for (const at of held)
    {
        words[at + f.ready] = 0;
    }
    const untouched = ()=>{
        compare(actual, before, where);
        compare(scratch, clean, where);
        assert.deepEqual(words, pending, where);
        if (original)
        {
            assert.deepEqual(raster.matches, original, where);
        }
    };
    const pending = words.slice();
    const requests = [];
    let result = raster.draw();
    for (const [status, at] of [[f.NEED_SRC, f.src], [f.NEED_DEST, f.dest]])
    {
        if (result === status)
        {
            untouched();
            requests.push(status);
            assert.notEqual(words[at + f.id], 0);
            words[at + f.ready] = pending[at + f.ready] = 1;
            result = raster.draw();
        }
    }
    assert.equal(result, answer, where);
    assert.deepEqual(words, pending, where);
    compare(actual, expected, where);
    if (after)
    {
        assert.deepEqual(raster.matches, after, where);
    }
    if (required)
    {
        actual.set(before);
        scratch.set(clean);
        if (original)
        {
            raster.matches.set(original);
        }
        assert.equal(kernel.draw(word, room, required - 1), f.NEED_ROOM, where);
        untouched();
        assert.equal(kernel.draw(word, room, required), answer, where);
        compare(actual, expected, where);
        compare(scratch.subarray(required), clean.subarray(required), where);
        if (after)
        {
            assert.deepEqual(raster.matches, after, where);
        }
    }
    return { painted, answer, requests, required };
}

/** @param {Fields} f @returns {Fields} */
function defaults(f){
    return { operation: f.BIT_BLT, x: 1, y: 1, width: 10, height: 7,
        src_x: 0, src_y: 0, src_width: 12, src_height: 9, clipped: 0, left: 2, top: 2,
        right: 12, bottom: 8, rop: SRCCOPY, mode: 3, constant_alpha: 137, per_pixel: 1, key: 0,
        brush: 0, color: 0x1265ef, hatch: 0, origin_x: 0, origin_y: 0, opaque: 0,
        background: 0xad5900, text: 0x80550f, src_background: 0x32fda8 };
}

/** @param {Raster} raster @param {Uint8Array} actual */
function directed(raster, actual){
    const f = raster.layout;
    const pick = numbers(271828);
    const side = program(raster, actual, pick, 32, 32);
    for (let table = 0; table < 256; table++)
    {
        const rop = (table << 16) | 0x40000042;
        for (const source of [1, -1])
        {
            // These eight bit planes exercise every row of this truth table in one pixel.
            side.images[0].surface.write(2, 2, 0xaaaaaaaa);
            side.images[1].surface.write(1, 1, 0xcccccccc);
            actual.set(side.expected);
            step(side, { rop, clipped: 1, color: 0xf0f0f0 }, source,
                `BitBlt table ${table}, source ${source}`);
            if (source === 1)
            {
                assert.equal(side.images[0].surface.read(2, 2) & 255, table);
            }
        }
        step(side, { operation: f.STRETCH_BLT, rop, mode: 1 + table % 4 },
            1, `StretchBlt table ${table}`);
    }
    const low = -0x80000000;
    const high = 0x7fffffff;
    const stretch = { operation: f.STRETCH_BLT };
    const alpha = { operation: f.ALPHA_BLEND };
    /** @type {Fields[]} */
    const edges = [
        { width: -1 }, { height: -2 }, { width: 0 }, { src_x: -42 }, { x: 0x7fffffff },
        { ...stretch, src_x: 100 }, { ...stretch, src_height: 0 },
        { ...stretch, src_x: 100, left: 17, clipped: 1 },
        { ...stretch, width: -0x80000000, x: 14, src_width: 13 },
        { ...stretch, height: 0x7fffffff, src_height: 0x7fffffff },
        { ...stretch, height: 7, src_height: 7, src_width: 10, src_x: 50, clipped: 1, top: 45 },
        { ...alpha, src_y: -22 }, { ...alpha, height: 0 }, { ...alpha, constant_alpha: 0 },
        { ...alpha, per_pixel: 0, constant_alpha: 255 },
        { width: high, height: high, src_x: low, x: high },
        { x: low, y: low, width: high, height: high, src_x: high, src_y: high },
        { ...stretch, width: high, height: high, src_width: high, src_height: high,
            x: -high + 9, y: -high + 6, src_x: -high + 9, src_y: -high + 6, mode: 4 },
        { ...stretch, x: high, y: high, width: low, height: low,
            src_x: high, src_y: high, src_width: low, src_height: low },
        { ...alpha, width: high, height: high, src_x: high, src_y: high,
            src_width: low, src_height: low },
        { ...alpha, x: high, y: high, width: low, height: low, src_x: low, src_y: low,
            src_width: low, src_height: low },
    ];
    for (const [i, args] of edges.entries())
    {
        step(side, args, 0, `extent or alpha edge ${i}`);
    }
    for (const rop of [SRCCOPY, SRCINVERT])
    {
        for (const [x, y] of [[1, 0], [0, 1], [1, 1], [0, 0]])
        {
            const op = { rop, x, y, src_x: 1 - x, src_y: 1 - y };
            assert.equal(step(side, op, 0, 'directional move').required, 0);
        }
    }
    for (const operation of [f.STRETCH_BLT, f.ALPHA_BLEND, f.TRANSPARENT_BLT])
    {
        const call = step(side, { operation, x: 12, width: -12 }, 0, 'snapshot');
        assert.equal(call.required, 12 * 9 * 4);
        assert.deepEqual(call.requests, [f.NEED_SRC, f.NEED_DEST]);
    }
    const fill = step(side, { rop: PATCOPY }, -1, 'source-free pattern');
    assert.deepEqual(fill.requests, [f.NEED_DEST]);
    assert.equal(step(side, {}, -1, 'missing source').answer, 0);
}

/** @param {Pick} pick @param {number} operation @param {Fields} f @returns {Fields} */
function nextCall(pick, operation, f){
    const mirror = operation !== f.BIT_BLT;
    const flipX = mirror && !pick(3);
    const flipY = mirror && !pick(3);
    const reverse = mirror && !pick(4);
    const upside = mirror && !pick(4);
    const width = pick(20);
    const height = pick(15);
    const sw = pick(20);
    const sh = pick(15);
    return { operation, x: pick(9) - 4 + (flipX ? width : 0), width: flipX ? -width : width,
        y: pick(9) - 4 + (flipY ? height : 0), height: flipY ? -height : height,
        src_x: pick(13) - 5 + (reverse ? sw : 0), src_width: reverse ? -sw : sw,
        src_y: pick(11) - 4 + (upside ? sh : 0), src_height: upside ? -sh : sh,
        mode: 1 + pick(4), rop: pick(3) ? SRCCOPY : pick(HIGH), clipped: pick(2),
        left: pick(6) - 1, top: pick(5) - 1, right: 6 + pick(13), bottom: 4 + pick(12),
        brush: [0, 0, 2, 1][pick(4)], hatch: pick(6), color: pick(HIGH), opaque: pick(2),
        origin_x: pick(20) - 10, origin_y: pick(20) - 10, text: pick(HIGH),
        background: pick(HIGH), src_background: pick(HIGH), per_pixel: pick(2),
        constant_alpha: pick(256), key: pick(2) ? 0 : pick(HIGH) };
}

/** @param {Raster} raster @param {Uint8Array} actual */
function seeded(raster, actual){
    const f = raster.layout;
    const formats = [1, 4, 8, 16, f.RGB_565, 24, 32, f.MONO_DDB];
    const operations = [f.BIT_BLT, f.STRETCH_BLT, f.ALPHA_BLEND, f.TRANSPARENT_BLT];
    const changed = [0, 0, 0, 0];
    let saved = 0;
    let failed = 0;
    for (let seed = 0; seed < PROGRAMS; seed++)
    {
        const pick = numbers((seed + 1) * 7919);
        const dst = formats[seed % formats.length];
        const src = formats[Math.floor(seed / formats.length)];
        const side = program(raster, actual, pick, dst, src);
        for (const operation of operations)
        {
            step(side, { operation, clipped: 1 }, 1, `format pair ${src} to ${dst}`);
        }
        for (let turn = 0; turn < TURNS; turn++)
        {
            const i = pick(4);
            const args = nextCall(pick, operations[i], f);
            const source = pick(3) ? 1 : 0;
            const call = step(side, args, source, `seed ${seed} turn ${turn} ${src} to ${dst}`);
            changed[i] += Number(call.painted);
            failed += Number(!call.answer);
            saved += Number(call.required > 0);
        }
    }
    for (const count of [...changed, saved, failed])
    {
        assert.ok(count > 20, `only ${count} cases reached`);
    }
}

/** Two different objects point into the same pitched rows.
 * @param {Raster} raster @param {Uint8Array} actual */
function aliased(raster, actual){
    const f = raster.layout;
    const side = program(raster, actual, numbers(546), 24, 24);
    const { surface, fields } = side.images[0];
    const { width, height, pitch, bytes, offset, topDown } = surface;
    side.images[1] = {
        surface: createSurface({ width: width - 1, height, pitch, bytes, offset: offset + 3,
            bitCount: 24, topDown }),
        fields: { ...fields, lo: fields.lo + 3, columns: width - 1, id: fields.id + 1 },
    };
    for (const operation of [f.BIT_BLT, f.STRETCH_BLT, f.ALPHA_BLEND])
    {
        const call = step(side, { operation, x: 2, y: 0 }, 1, 'overlapping byte ranges');
        assert.ok(call.required > 0);
    }
}

/** Exercise the actual delivery, including a different color in every missing byte.
 * @param {Raster} raster @param {Uint8Array} actual */
function refill(raster, actual){
    const { layout: f, words } = raster;
    const side = program(raster, actual, numbers(967), 32, 24);
    const args = { ...defaults(f), operation: f.ALPHA_BLEND };
    words.fill(0);
    set(raster, 0, { version: f.VERSION, ...args });
    set(raster, f.src, { ...side.images[1].fields, ready: 0 });
    set(raster, f.dest, { ...side.images[0].fields, ready: 0 });
    const data = actual.slice();
    const start = actual.slice();
    for (const at of [f.src, f.dest])
    {
        const offset = words[at + f.hi] * HIGH + words[at + f.lo] - actual.byteOffset;
        for (let i = offset; i < offset + words[at + f.bytes]; i++)
        {
            start[i] ^= 255;
        }
    }
    actual.set(start);
    for (const [status, at] of [[f.NEED_SRC, f.src], [f.NEED_DEST, f.dest]])
    {
        const command = words.slice();
        assert.equal(raster.draw(), status);
        assert.deepEqual(words, command);
        compare(actual, start, 'not resident');
        const offset = words[at + f.hi] * HIGH + words[at + f.lo] - actual.byteOffset;
        const supplied = data.subarray(offset, offset + words[at + f.bytes]);
        actual.set(supplied, offset);
        start.set(supplied, offset);
        words[at + f.ready] = 1;
    }
    assert.equal(raster.draw(), Number(reference(side, args, 1)));
    compare(actual, side.expected, 'after delivery');
}

/** @param {Raster} raster @param {Uint8Array} actual */
function invalid(raster, actual){
    const { layout: f, words, kernel, word, room } = raster;
    const { images } = program(raster, actual, numbers(1901), 32, 32);
    const start = actual.slice();
    const scratch = new Uint8Array(actual.buffer, room * 4, ROOM);
    const clean = scratch.slice();
    words.fill(0);
    set(raster, 0, { version: f.VERSION, ...defaults(f), operation: f.ALPHA_BLEND });
    set(raster, f.dest, images[0].fields);
    set(raster, f.src, images[0].fields);
    const good = words.slice();
    const unchanged = ()=>{
        compare(actual, start, 'rejected');
        compare(scratch, clean, 'rejected scratch');
    };
    for (const bad of [0, 0xffffffff, Math.floor(actual.buffer.byteLength / 4) - 1])
    {
        assert.equal(kernel.draw(bad, room, ROOM), f.BAD_RECORD);
        unchanged();
    }
    for (const bad of [0, word, actual.byteOffset / 4, 0xffffffff, -2])
    {
        assert.equal(kernel.draw(word, bad, ROOM), f.BAD_RECORD);
        unchanged();
    }
    /** @type {Fields[]} */
    const malformed = [{ bytes: images[0].fields.bytes - 1 }, { pitch: 1 }, { pitch: 0 },
        { bytes: 0 }, { columns: 0 }, { rows: -1 }, { pitch: -1 },
        { rows: 0 }, { columns: -1 }, { bottom_up: 2 }, { ready: 3 }, { hi: 0xffffffff },
        { lo: 0xfffffff0, hi: 0xffffffff }, { pitch: 0x80000000, rows: 2 },
        { lo: word * 4, hi: 0 }, { lo: 0, hi: 0 }, { hi: 2 },
        { format: 8, entries: 257 }, { format: 4, entries: 1, palette_hi: 0xffffffff },
        { format: 8, entries: 2, palette_lo: images[0].fields.lo }];
    for (const at of [f.src, f.dest])
    {
        for (const change of malformed)
        {
            words.set(good);
            set(raster, at, change);
            const command = words.slice();
            assert.equal(raster.draw(), f.BAD_RECORD, JSON.stringify(change));
            assert.deepEqual(words, command);
            unchanged();
        }
    }
    words.set(good);
    for (const capacity of [-1, -2, 0x80000000])
    {
        assert.equal(kernel.draw(word, room, capacity), f.BAD_RECORD);
        unchanged();
    }
    const end = actual.byteOffset + actual.length;
    assert.equal(kernel.draw(word, end / 4 - 1, 0x7fffffff), f.BAD_RECORD);
    assert.equal(kernel.draw(word, 0, 0), f.NEED_ROOM);
    unchanged();
    words[f.dest + f.id] = 0;
    assert.equal(raster.draw(), 0);
    unchanged();
    words.set(good);
    words[f.version]++;
    assert.equal(raster.draw(), f.BAD_RECORD);
    unchanged();
    /** @type {Fields[]} */
    const unsupported = [{ operation: 99 }, { operation: f.STRETCH_BLT, mode: 5 },
        { operation: f.BIT_BLT, rop: PATCOPY, brush: 3 }, { per_pixel: 2 }];
    for (const change of unsupported)
    {
        words.set(good);
        set(raster, 0, change);
        assert.throws(()=>raster.draw(), /Unsupported raster/);
        unchanged();
    }
    words.set(good);
    words[f.src + f.format] = 12;
    assert.throws(()=>raster.draw(), /Unsupported raster/);
    unchanged();
}

/** @param {Raster} raster @param {Uint8Array} actual @param {boolean} separate */
function overlapReview(raster, actual, separate){
    const { layout: f, words, kernel, word, room } = raster;
    const height = separate ? 1 : 2;
    const data = new Uint32Array([1, 2]);
    const bytes = new Uint8Array(data.buffer, 0, height * 4);
    const dest = createSurface({ width: 1, height, pitch: 4, bytes, topDown: separate });
    const src = createSurface({ width: 1, height, pitch: 4,
        bytes: separate ? bytes.subarray() : bytes });
    actual.fill(0x5d);
    actual.set(bytes, 16);
    const before = actual.slice();
    const start = actual.byteOffset + 16;
    const fields = { columns: 1, rows: height, pitch: 4, bytes: bytes.length, ready: 1,
        format: 32, lo: start >>> 0, hi: Math.floor(start / HIGH) };
    const x = Number(separate);
    const args = { x, y: 0, width: 1, height, srcX: x, srcY: 0, srcWidth: 1, srcHeight: 1,
        mode: 3, rop: SRCCOPY, src, dest };
    words.fill(0);
    set(raster, 0, { version: f.VERSION, operation: separate ? f.STRETCH_BLT : f.BIT_BLT,
        x, width: 1, height, src_x: x, src_width: 1, src_height: 1, rop: SRCCOPY, mode: 3 });
    set(raster, f.dest, { ...fields, id: 8, view: 8, bottom_up: Number(!separate) });
    set(raster, f.src, { ...fields, id: 9, view: separate ? 9 : 8 });
    const scratch = new Uint8Array(actual.buffer, room * 4, ROOM).fill(0xc5);
    const clean = scratch.slice();
    if (separate)
    {
        assert.notEqual(src.bytes, dest.bytes);
        assert.equal(stretchBlt(args), true);
        assert.equal(raster.draw(), 1);
    }
    else
    {
        assert.equal(bitBlt(args), true);
        assert.deepEqual([...data], [1, 1]);
        assert.equal(kernel.draw(word, room, 8), f.UNSUPPORTED);
        assert.throws(()=>raster.draw(), /Unsupported raster/);
    }
    compare(actual, before, 'overlapping views');
    compare(scratch, clean, 'overlapping scratch');
    if (separate)
    {
        // With a nonempty target, distinct views over the same pixels may smear the source.
        words[f.x] = words[f.src_x] = 0;
        for (const operation of [f.BIT_BLT, f.STRETCH_BLT, f.ALPHA_BLEND, f.TRANSPARENT_BLT])
        {
            words[f.operation] = operation;
            const command = words.slice();
            assert.throws(()=>raster.roomBytes(), /Unsupported raster/);
            assert.throws(()=>raster.draw(), /Unsupported raster/);
            assert.deepEqual(words, command);
            compare(actual, before, 'separate aliased views');
            compare(scratch, clean, 'separate aliased views');
        }
    }
    else
    {
        // A genuine stretch over one byte object takes a snapshot, even for opposite row orders.
        data.set([1, 2]);
        words[f.operation] = f.STRETCH_BLT;
        words[f.mode] = 4;
        words[f.src_height] = 2;
        assert.equal(stretchBlt({ ...args, mode: 4, srcHeight: 2 }), true);
        assert.deepEqual([...data], [2, 1]);
        assert.equal(raster.draw(), 1);
        before.set(bytes, 16);
        compare(actual, before, 'same view stretch');
    }
}

/** @param {Raster} raster @param {Uint8Array} actual */
function livePalette(raster, actual){
    const { layout: f, words } = raster;
    raster.matches.fill(0);
    const { section, view, fns, bytes } = gdiMachine(1, 1);
    const { dc, at } = section(1, 1, { bitCount: 8 });
    const white = 0xffffff;
    const brush = fns.CreateSolidBrush.handler([white]);
    fns.SelectObject.handler([dc, brush]);
    const quads = 0x1000;
    const start = actual.byteOffset + 16;
    const palette = actual.byteOffset + 64;
    words.fill(0);
    set(raster, 0, { version: f.VERSION, operation: f.BIT_BLT, width: 1, height: 1,
        color: white, rop: PATCOPY });
    set(raster, f.dest, { id: 7, lo: start >>> 0, hi: Math.floor(start / HIGH), ready: 1,
        columns: 1, rows: 1, pitch: 4, bytes: 4, format: 8, entries: 256,
        matches: raster.matches.byteOffset / 4,
        palette_lo: palette >>> 0, palette_hi: Math.floor(palette / HIGH) });
    actual.fill(0xba);
    /** @param {number} index */
    const draw = index=>{
        assert.equal(fns.GetDIBColorTable.handler([dc, 0, 256, quads]), 256);
        actual.set(bytes.subarray(quads, quads + 1024), 64);
        bytes[at] = actual[16] = 0xba;
        const expected = actual.slice();
        assert.equal(fns.PatBlt.handler([dc, 0, 0, 1, 1, PATCOPY]), 1);
        assert.equal(bytes[at], index);
        expected[16] = index;
        assert.equal(raster.draw(), 1);
        compare(actual, expected, 'live DIB palette');
    };
    draw(1);
    view.setUint32(quads, white, true);
    assert.equal(fns.SetDIBColorTable.handler([dc, 0, 1, quads]), 1);
    draw(1);
    view.setUint32(quads, 0, true);
    assert.equal(fns.SetDIBColorTable.handler([dc, 1, 1, quads]), 1);
    draw(0);

    // Clearing an invalidated exact hit must not turn a nearest-only result into a cache hit.
    view.setUint32(quads, 0x777777, true);
    assert.equal(fns.SetDIBColorTable.handler([dc, 0, 1, quads]), 1);
    draw(0);
    view.setUint32(quads, 0xaaaaaa, true);
    assert.equal(fns.SetDIBColorTable.handler([dc, 1, 1, quads]), 1);
    draw(1);

    // A transparent gap never looks up the foreground. An earlier duplicate wins afterwards.
    view.setUint32(quads, white, true);
    assert.equal(fns.SetDIBColorTable.handler([dc, 1, 1, quads]), 1);
    const hatch = fns.CreateHatchBrush.handler([0, white]);
    assert.ok(hatch);
    fns.SelectObject.handler([dc, hatch]);
    fns.SetBkMode.handler([dc, 1]);
    words[f.brush] = 2;
    draw(0xba);
    view.setUint32(quads, white, true);
    assert.equal(fns.SetDIBColorTable.handler([dc, 0, 1, quads]), 1);
    fns.SelectObject.handler([dc, brush]);
    words[f.brush] = 0;
    draw(0);

    const command = words.slice();
    const before = actual.slice();
    const history = raster.matches.slice();
    const scratch = new Uint8Array(actual.buffer, raster.room * 4, ROOM);
    const clean = scratch.slice();
    /** @type {Fields[]} */
    const invalidFields = [{ matches: 0 }, { matches: -1 }, { matches: raster.word },
        { matches: raster.room }, { matches: start / 4 }, { matches: palette / 4 },
        { palette_lo: 0, palette_hi: 0 }, { palette_hi: -1 }, { entries: -1 }, { entries: 0 },
        { palette_lo: raster.room * 4, palette_hi: 0 },
        { palette_lo: raster.matches.byteOffset, palette_hi: 0 },
        { palette_lo: start >>> 0 }];
    for (const fields of invalidFields)
    {
        words.set(command);
        set(raster, f.dest, fields);
        assert.equal(raster.draw(), f.BAD_RECORD, JSON.stringify(fields));
        compare(actual, before, 'invalid palette command');
        compare(scratch, clean, 'invalid palette scratch');
        assert.deepEqual(raster.matches, history);
    }
}

/** The public entry is the only path here, including when a room is supplied after refusal.
 * @param {Run} run @param {Uint8Array} actual */
function lifetime(run, actual){
    const first = createRaster(run);
    const { layout: f, word, clear, set: write, get, draw, roomBytes, reserve, dispose } = first;
    const start = actual.byteOffset + 16;
    const imageFields = { id: 11, lo: start >>> 0, hi: Math.floor(start / HIGH), bytes: 12,
        ready: 1, columns: 2, rows: 1, pitch: 12, format: 32 };
    /** @param {ReturnType<typeof createRaster>} entry */
    const prepare = entry=>{
        entry.clear();
        entry.set(f.operation, f.STRETCH_BLT);
        entry.set(f.x, 2);
        entry.set(f.width, -2);
        entry.set(f.height, 1);
        entry.set(f.src_width, 2);
        entry.set(f.src_height, 1);
        entry.set(f.rop, SRCCOPY);
        entry.set(f.mode, 3);
        for (const [name, value] of Object.entries(imageFields))
        {
            entry.set(f.dest + f[name], value);
            entry.set(f.src + f[name], value);
        }
    };
    actual.fill(0x9b);
    actual.set([1, 2, 3, 4, 5, 6, 7, 8], 16);
    const before = actual.slice();
    const expected = before.slice();
    const surface = createSurface({ width: 2, height: 1, pitch: 12, bytes: expected, offset: 16 });
    assert.equal(stretchBlt({ src: surface, dest: surface, x: 2, y: 0, width: -2, height: 1,
        srcX: 0, srcY: 0, srcWidth: 2, srcHeight: 1, mode: 3, rop: SRCCOPY }), true);
    prepare(first);
    const command = new Uint32Array(run.memory.buffer, word * 4, f.WORDS);
    const pending = command.slice();
    assert.equal(first.room, 0);
    assert.equal(get(f.width), 0xfffffffe);
    for (const value of [-1, 0x80000000, HIGH, NaN, Infinity, 1.5])
    {
        assert.throws(()=>createRaster(run, value), RangeError);
        assert.throws(()=>reserve(value), RangeError);
        assert.throws(()=>write(value, 0), RangeError);
        assert.throws(()=>get(value), RangeError);
    }
    for (const value of [-0x80000001, HIGH, NaN, Infinity, 0.25])
    {
        assert.throws(()=>write(f.width, value), RangeError);
    }
    assert.throws(()=>write(f.WORDS, 0), RangeError);
    assert.equal(roomBytes(), 8);
    assert.equal(draw(), f.NEED_ROOM);
    reserve(7);
    const short = new Uint8Array(run.memory.buffer, first.room * 4, 7).fill(0x7d);
    assert.equal(draw(), f.NEED_ROOM);
    assert.ok(short.every(byte=>byte === 0x7d));
    compare(actual, before, 'live short room');
    assert.deepEqual(command, pending);
    reserve(8);
    assert.equal(draw(), 1);
    compare(actual, expected, 'live scratch retry');
    dispose();
    dispose();
    // The allocator can hand out other free grains first. Keep them until the old one returns.
    const others = [];
    let next = createRaster(run);
    try
    {
        while (next.word !== word && others.length < 128)
        {
            others.push(next);
            next = createRaster(run);
        }
        next.reserve(8);
        assert.equal(next.word, word, 'Cellar reused the released command');
        prepare(next);
        const guard = new Uint8Array(run.memory.buffer, next.room * 4, 8).fill(0xb7);
        const held = new Uint32Array(run.memory.buffer, next.word * 4, f.WORDS);
        const snapshot = held.slice();
        for (const stale of [draw, roomBytes, clear, ()=>reserve(16), ()=>write(0, 0),
            ()=>get(0), ()=>first.word, ()=>first.room])
        {
            assert.throws(stale, /raster released/);
        }
        dispose();
        assert.deepEqual(held, snapshot);
        assert.ok(guard.every(byte=>byte === 0xb7));
        compare(actual, expected, 'released entry');
        assert.equal(next.draw(), 1);
        compare(actual, before, 'new owner');
    }
    finally
    {
        next.dispose();
        others.forEach(entry=>entry.dispose());
    }
}

for (const wide of [false, true])
{
    test(`shared raster matches GDI with ${wide ? 64 : 32}-bit addresses`, async t=>{
        const run = await createMemory({ memory: { hot: 32 << 20, reserve: wide ? HIGH : 0 },
            threads: 2, small: 1 << 16 });
        assert.equal(run.address, wide ? 'i64' : 'i32');
        const raster = fixture(run);
        const low = run.place(SLOT * 2);
        // Keep the low address occupied. A lost high word must fail even on a write-only fill.
        const placed = wide ? run.place(HIGH, { reaching: true }) : 0;
        const at = low + (wide ? HIGH : 0);
        if (wide)
        {
            run.reach(placed, at - placed, at - placed + SLOT * 2);
        }
        const buffer = run.memory.buffer;
        assert.ok(buffer instanceof SharedArrayBuffer);
        const actual = new Uint8Array(buffer, at, SLOT * 2);
        const shadow = new Uint8Array(buffer, low, SLOT * 2).fill(0xa6);
        try
        {
            checkLayout(raster, wide);
            await t.test('opposite row orders', ()=>overlapReview(raster, actual, false));
            await t.test('distinct views', ()=>overlapReview(raster, actual, true));
            await t.test('SetDIBColorTable', ()=>livePalette(raster, actual));
            await t.test('scratch and reused command', ()=>lifetime(run, actual));
            directed(raster, actual);
            seeded(raster, actual);
            aliased(raster, actual);
            refill(raster, actual);
            invalid(raster, actual);
            if (wide)
            {
                assert.ok(shadow.every(byte=>byte === 0xa6));
            }
            /** @type {number[]} */
            const losses = [];
            const reported = createRaster(run, 0, code=>losses.push(code));
            try
            {
                reported.set(reported.layout.operation, 1234);
                assert.equal(reported.draw(), reported.layout.UNSUPPORTED);
                assert.deepEqual(losses, [1234]);
            }
            finally
            {
                reported.dispose();
            }
        }
        finally
        {
            raster.dispose();
            run.give(low);
            if (wide)
            {
                run.give(placed);
            }
            run.close();
        }
    });
}
