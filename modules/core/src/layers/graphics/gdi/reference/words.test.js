/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Raster operations on a bitmap's own words, against a reference that takes one pixel at a
 * time and one bit at a time: random blits, pens and pixels in every depth, all 256 tables.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesMadeIn } from '../../opengl/allocation-by-file.fixture.js';
import { TRANSPARENT_PIXEL } from './brush.js';
import { bitBlt, stretchBlt } from './blit.js';
import { rop2Table } from './rop.js';
import { createPainter } from './shapes.js';
import { createSurface, viewOf } from '../surface.js';
import { wordsOf } from './words.js';

/** Pseudorandom whole numbers below `most`, the same for one seed. @param {number} seed */
function dice(seed){
    let state = seed >>> 0;
    return (/** @type {number} */ most)=>{
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return Math.floor(state / 0x1_0000_0000 * most);
    };
}

/** Entry 5 is entry 2 again: an index is kept, not found anew by its colour. */
const TABLE = [0, 0xffffff, 0xff0000, 0x00ff00, 0x0000ff, 0xff0000, 0x808080, 0x123456];
const KINDS = [
    { bitCount: 32 }, { bitCount: 32, masks: [0xff, 0xff00, 0xff0000] },
    { bitCount: 32, masks: [0x3ff00000, 0xffc00, 0x3ff] }, { bitCount: 24 },
    { bitCount: 16, format: '565' }, { bitCount: 16, format: '555' },
    { bitCount: 16, masks: [0xf00, 0xf0, 0xf] },
    { bitCount: 8, palette: [...TABLE, ...new Array(248).fill(0).map((_, at)=>at * 0x10101)] },
    { bitCount: 4, palette: [...TABLE, ...new Array(8).fill(0x404040)] },
    { bitCount: 1, palette: [0xff0000, 0x0000ff] },
    { bitCount: 1, palette: [0, 0xffffff], mono: true },
];

const [WIDTH, HEIGHT] = [23, 11];
/** @param {ReturnType<typeof dice>} roll @param {any} kind */
const surfaceOf = (roll, kind)=>{
    const surface = createSurface({ width: WIDTH, height: HEIGHT, topDown: roll(2) === 0,
        ...kind });
    surface.bytes.forEach((_, at)=>{
        surface.bytes[at] = roll(256);
    });
    return surface;
};

/** Where a pixel's bits are, first and how many, in a surface's bytes. */
const bitsAt = (/** @type {any} */ surface, /** @type {number} */ x, /** @type {number} */ y)=>
    ((surface.topDown ? y : HEIGHT - 1 - y) * surface.pitch * 8) + x * surface.bitCount;
/**
 * A word as the reference reads it: a byte's top bits first, its bytes lowest first.
 *
 * @param {any} surface @param {Uint8Array} bytes @param {number} x @param {number} y
 */
const wordAt = (surface, bytes, x, y)=>{
    const at = bitsAt(surface, x, y);
    const depth = surface.bitCount;
    if (depth < 8)
    {
        return (bytes[at >> 3] >> (8 - depth - (at & 7))) & ((1 << depth) - 1);
    }
    let word = 0;
    for (let index = depth / 8 - 1; index >= 0; index--)
    {
        word = word * 256 + bytes[(at >> 3) + index];
    }
    return word;
};
/**
 * And as it writes it.
 *
 * @param {any} surface @param {Uint8Array} bytes @param {number} x @param {number} y
 * @param {number} word
 */
const setWordAt = (surface, bytes, x, y, word)=>{
    const at = bitsAt(surface, x, y);
    const depth = surface.bitCount;
    if (depth < 8)
    {
        const shift = 8 - depth - (at & 7);
        const mask = ((1 << depth) - 1) << shift;
        bytes[at >> 3] = (bytes[at >> 3] & ~mask) | ((word << shift) & mask);
        return;
    }
    for (let index = 0; index < depth / 8; index++)
    {
        bytes[(at >> 3) + index] = Math.floor(word / 256 ** index) % 256;
    }
};
/**
 * An operation a bit at a time, by its table's definition.
 *
 * @param {number} table @param {number} p @param {number} s @param {number} d
 */
const slowly = (table, p, s, d)=>{
    let out = 0;
    for (let bit = 0; bit < 32; bit++)
    {
        const which = ((p >>> bit) & 1) * 4 + ((s >>> bit) & 1) * 2 + ((d >>> bit) & 1);
        out += ((table >>> which) & 1) * 2 ** bit;
    }
    return out;
};

test('a blit of any table in any depth is each pixel\'s word through the operation', ()=>{
    const drawn = new Set();
    for (let seed = 0; seed < 5632; seed++)
    {
        const roll = dice(seed * 7919 + 1);
        const table = seed & 0xff;
        const background = roll(256);
        const kind = KINDS[(seed >> 8) % KINDS.length];
        const whole = surfaceOf(roll, kind);
        const at = { left: roll(6) - 2, top: roll(6) - 2 };
        const dest = roll(4) > 0 ? whole
            : viewOf(whole, { ...at, right: at.left + WIDTH, bottom: at.top + HEIGHT });
        const [viewX, viewY] = dest === whole ? [0, 0] : [at.left, at.top];
        const which = roll(3);
        // One memory, a surface of the same make, or one of another.
        const src = which === 0 ? dest : surfaceOf(roll, which === 1 ? kind
            : KINDS[roll(KINDS.length)]);
        const own = which === 0 ? whole : /** @type {any} */ (src);
        const [x, y, width, height] = [roll(20) - 4, roll(10) - 3, roll(24), roll(12)];
        const [srcX, srcY] = [roll(12) - 4, roll(8) - 3];
        const clip = { left: roll(5), top: roll(4), right: WIDTH - roll(5),
            bottom: HEIGHT - roll(4) };
        const colours = [0, 0xffffff, 0xff0000, 0x336699, TRANSPARENT_PIXEL];
        const solid = colours[roll(4)];
        const pattern = roll(2) === 0 ? Object.assign(()=>solid, { solid })
            : (/** @type {number} */ px, /** @type {number} */ py)=>colours[(px * 3 + py + 60) % 5];
        const mask = roll(3) === 0
            ? (/** @type {number} */ px, /** @type {number} */ py)=>(px * 5 + py) % 3 !== 0 : null;
        const uses = (/** @type {number} */ operand)=>[table, ...(mask ? [background] : [])]
            .some(each=>[0, 1, 2, 3, 4, 5, 6, 7].some(index=>((each >> index) & 1)
                !== ((each >> (index ^ operand)) & 1)));
        const convert = which === 2 && roll(3) === 0
            ? (/** @type {number} */ pixel)=>(pixel & 0x80 ? 0xffffff : 0x0000ff) : null;

        const before = whole.bytes.slice();
        const source = own.bytes.slice();
        const expected = before.slice();
        const same = which !== 2 || src.layout === dest.layout
            && JSON.stringify(src.palette) === JSON.stringify(dest.palette);
        for (let py = Math.max(0, clip.top); py < Math.min(HEIGHT, clip.bottom); py++)
        {
            for (let px = Math.max(0, clip.left); px < Math.min(WIDTH, clip.right); px++)
            {
                const [fromX, fromY] = [px - x + srcX, py - y + srcY];
                const [toX, toY] = [px + viewX, py + viewY];
                const p = uses(4) ? pattern(px, py) : 0;
                if (px < x || py < y || px >= x + width || py >= y + height
                    || fromX < 0 || fromY < 0 || fromX >= WIDTH || fromY >= HEIGHT
                    || p === TRANSPARENT_PIXEL
                    || toX < 0 || toY < 0 || toX >= WIDTH || toY >= HEIGHT)
                {
                    continue;
                }
                const [sx, sy] = which === 0 ? [fromX + viewX, fromY + viewY] : [fromX, fromY];
                const seen = sx >= 0 && sy >= 0 && sx < WIDTH && sy < HEIGHT;
                const held = seen ? wordAt(own, source, sx, sy) : 0;
                const shown = (convert ?? (pixel=>pixel))(/** @type {any} */ (own).read(sx, sy));
                // Into eight bits a deeper source's colour is cut to five bits a channel first.
                const cut = kind.bitCount === 8 && own.bitCount > 8;
                const s = same && !convert ? held : /** @type {any} */ (whole).toWord(
                    cut ? (shown & 0xf8f8f8) + 0x040404 : shown);
                setWordAt(whole, expected, toX, toY, slowly(mask && !mask(px, py) ? background
                    : table, /** @type {any} */ (whole).toWord(p), s, wordAt(whole, before, toX,
                    toY)));
            }
        }
        assert.equal(bitBlt({ dest, clip, x, y, width, height, src, srcX, srcY, pattern, convert,
            mask, rop: ((background << 24) | (table << 16)) >>> 0 }), true);
        if (!before.every((byte, index)=>byte === expected[index]))
        {
            drawn.add(kind);
        }
        assert.deepEqual(whole.bytes, expected, `seed ${seed}: ${JSON.stringify({ kind, table,
            which, x, y, width, height, srcX, srcY, clip, view: dest !== whole,
            masked: mask !== null })}`);
    }
    assert.equal(drawn.size, KINDS.length, 'every depth drew something');
});

test('a pen, one pixel at a time, is the same operation in every depth', ()=>{
    for (const [index, kind] of KINDS.entries())
    {
        for (let rop2 = 1; rop2 <= 16; rop2++)
        {
            const roll = dice(index * 100 + rop2);
            const surface = surfaceOf(roll, kind);
            const expected = surface.bytes.slice();
            const painter = createPainter(surface, undefined, rop2);
            for (let count = 0; count < 40; count++)
            {
                const [x, y] = [roll(WIDTH), roll(HEIGHT)];
                const pixel = [0, 0xffffff, 0xff0000, 0x336699][roll(4)];
                setWordAt(surface, expected, x, y, slowly(rop2Table(rop2), surface.toWord?.(pixel)
                    ?? 0, roll(2), wordAt(surface, expected, x, y)));
                painter.plot(x, y, pixel);
            }
            assert.deepEqual(surface.bytes, expected,
                `${JSON.stringify(kind)} operation ${rop2}`);
        }
    }
});

test('a stretch at its own size is the blit', ()=>{
    for (let seed = 0; seed < 512; seed++)
    {
        const roll = dice(seed + 77);
        const kind = KINDS[seed % KINDS.length];
        const [one, other] = [0, 1].map(()=>surfaceOf(dice(seed), kind));
        const src = surfaceOf(roll, KINDS[roll(KINDS.length)]);
        const options = { x: roll(8), y: roll(5), width: 1 + roll(12), height: 1 + roll(5),
            src, srcX: roll(8), srcY: roll(5), pattern: ()=>0x336699, rop: roll(256) << 16 };
        bitBlt({ ...options, dest: one });
        stretchBlt({ ...options, dest: other, srcWidth: options.width, srcHeight: options.height });
        assert.deepEqual(other.bytes, one.bytes, `seed ${seed}: ${JSON.stringify(kind)}`);
    }
});

test('the words of a surface with no table are asked for with nothing made', async()=>{
    const DRAWS = 10_000;
    const surface = createSurface({ width: 1, height: 1, bitCount: 32 });
    const made = await bytesMadeIn('gdi/reference/words.js', ()=>{
        for (let i = 0; i < DRAWS; i++)
        {
            wordsOf(surface);
        }
    }, { windows: 4 }) / DRAWS;
    assert.ok(made < 8, `${made} bytes a draw`);
});
