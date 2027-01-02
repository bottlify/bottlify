/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    BS_HATCHED,
    BS_NULL,
    BS_PATTERN,
    BS_SOLID,
    HS_CROSS,
    HS_FDIAGONAL,
    HS_HORIZONTAL,
    HS_VERTICAL,
    OPAQUE,
    TRANSPARENT,
    TRANSPARENT_PIXEL,
    createPattern,
    solidPattern,
} from './brush.js';

const ORIGIN = { x: 0, y: 0 };
const RED_COLOR = 0x000000ff;
const RED_PIXEL = 0x00ff0000;
const WHITE = 0x00ffffff;

test('a solid brush is the same pixel everywhere', ()=>{
    const pattern = createPattern({
        attributes: { style: BS_SOLID, color: RED_COLOR },
        bkMode: OPAQUE,
        bkColor: 0,
        origin: ORIGIN,
    });
    assert.equal(pattern(0, 0), RED_PIXEL);
    assert.equal(pattern(37, 91), RED_PIXEL);
    assert.equal(solidPattern(RED_COLOR)(5, 5), RED_PIXEL);
});

test('a null brush paints nothing at all', ()=>{
    const pattern = createPattern({
        attributes: { style: BS_NULL, color: RED_COLOR },
        bkMode: OPAQUE,
        bkColor: WHITE,
        origin: ORIGIN,
    });
    assert.equal(pattern(0, 0), TRANSPARENT_PIXEL);
});

test('a hatch repeats every eight pixels from the brush origin', ()=>{
    /** @param {number} hatch @param {{x: number, y: number}} origin */
    const hatched = (hatch, origin)=>createPattern({
        attributes: { style: BS_HATCHED, color: RED_COLOR, hatch },
        bkMode: TRANSPARENT,
        bkColor: WHITE,
        origin,
    });

    /** The tile's pixels a hatch paints. @param {number} hatch @param {any} [origin] */
    const tile = (hatch, origin = ORIGIN)=>{
        const pattern = hatched(hatch, origin);
        return Array.from({ length: 8 }, (_, y)=>Array.from({ length: 8 }, (_each, x)=>{
            assert.equal(pattern(x + 8, y + 16), pattern(x, y));
            return pattern(x, y) === RED_PIXEL ? 'x' : '.';
        }).join(''));
    };
    // Wine's dib.c "hatch brushes": of every row and column the lines could be in, only
    // these have Windows' hash.
    const [column, line] = ['....x...', 'xxxxxxxx'];
    const rows = (/** @type {string} */ on, /** @type {string} */ off, at = 3)=>
        Array.from({ length: 8 }, (_, y)=>(y === at ? on : off));
    assert.deepEqual(tile(HS_HORIZONTAL), rows(line, '........'));
    assert.deepEqual(tile(HS_VERTICAL), rows(column, column));
    assert.deepEqual(tile(HS_CROSS), rows(line, column));
    const diagonal = tile(HS_FDIAGONAL);
    assert.ok(diagonal.every((row, y)=>row.indexOf('x') === y && row.lastIndexOf('x') === y));

    // Moving the origin moves the whole tile, which is what a brush origin is
    // for: two adjacent fills line up instead of stepping.
    assert.deepEqual(tile(HS_HORIZONTAL, { x: 0, y: 3 }), rows(line, '........', 6));
});

test('the background mode decides what a hatch leaves between its lines', ()=>{
    /** @param {number} bkMode */
    const gap = bkMode=>createPattern({
        attributes: { style: BS_HATCHED, color: RED_COLOR, hatch: HS_HORIZONTAL },
        bkMode,
        bkColor: WHITE,
        origin: ORIGIN,
    })(0, 1);
    assert.equal(gap(TRANSPARENT), TRANSPARENT_PIXEL);
    assert.equal(gap(OPAQUE), 0x00ffffff);
});

test('a pattern brush tiles its bitmap and wraps at negative coordinates', ()=>{
    // The copy the bookkeeping half takes: rows top-down, WORD-padded.
    const pixels = new Uint8Array(new Uint32Array([
        0x00111111, 0x00222222,
        0x00333333, 0x00444444,
    ]).buffer);
    const pattern = createPattern({
        attributes: {
            style: BS_PATTERN, color: RED_COLOR,
            pattern: { width: 2, height: 2, bitCount: 32, pixels },
        },
        bkMode: OPAQUE,
        bkColor: WHITE,
        origin: ORIGIN,
    });
    assert.equal(pattern(0, 0), 0x00111111);
    assert.equal(pattern(3, 2), 0x00222222);
    assert.equal(pattern(-1, -1), 0x00444444, 'a modulo that goes negative wraps the wrong way');
});

test('a monochrome pattern is drawn in the context\'s colours, and as bits into a mask', ()=>{
    // A 0 bit is the text colour and a 1 bit the background colour, opaque
    // whatever the background mode.
    const pixels = new Uint8Array([0b01000000, 0]);
    /** @param {boolean} mono */
    const monochrome = mono=>createPattern({
        attributes: { style: BS_PATTERN, pattern: { width: 2, height: 1, bitCount: 1, pixels } },
        bkMode: TRANSPARENT,
        bkColor: WHITE,
        textColor: RED_COLOR,
        mono,
        origin: ORIGIN,
    });
    assert.deepEqual([monochrome(false)(0, 0), monochrome(false)(1, 0)], [RED_PIXEL, WHITE]);
    assert.deepEqual([monochrome(true)(0, 0), monochrome(true)(1, 0)], [0, WHITE]);
});

test('a pattern copied from a DIB section keeps the section\'s colours', ()=>{
    // One bit a pixel here is a colour table of two, not monochrome.
    const pattern = createPattern({
        attributes: {
            style: BS_PATTERN,
            pattern: {
                width: 2, height: 1, bitCount: 1, pixels: new Uint8Array([0b01000000, 0]),
                dib: true, palette: [0x00123456, 0x00abcdef],
            },
        },
        bkMode: OPAQUE,
        bkColor: WHITE,
        textColor: RED_COLOR,
        origin: ORIGIN,
    });
    assert.deepEqual([pattern(0, 0), pattern(1, 0)], [0x00123456, 0x00abcdef]);
});

test('a pattern brush with no bitmap behind it falls back to its colour', ()=>{
    const pattern = createPattern({
        attributes: { style: BS_PATTERN, color: RED_COLOR },
        bkMode: OPAQUE,
        bkColor: WHITE,
        origin: ORIGIN,
    });
    assert.equal(pattern(0, 0), RED_PIXEL);
});

test('a deep brush is halftoned onto one bit, by brightness over its own four by four pixels', ()=>{
    // Wine's dib.c "top-down 8888 dib brush patblt" on one bit: green at the brush's (0, 1) is
    // light and at (1, 1) dark, red light only where the halftone lifts the most, black never.
    const [RED, GREEN, LIGHT] = [0xff0000, 0x00ff00, 0xffffff];
    /** @param {number} pixel */
    const shown = pixel=>{
        const pixels = new Uint8Array(new Uint32Array(16).fill(pixel).buffer);
        const pattern = createPattern({ bkMode: OPAQUE, bkColor: 0, origin: { x: 1, y: 1 },
            oneBit: [7, 9], attributes: { style: BS_PATTERN, pattern: { width: 4, height: 4,
                bitCount: 32, pixels, dib: true } } });
        return [0, 1, 2, 3].map(y=>[0, 1, 2, 3].map(x=>(pattern(x + 1, y + 1) === 9 ? '#' : '.'))
            .join(''));
    };
    assert.deepEqual(shown(0), ['....', '....', '....', '....']);
    assert.deepEqual(shown(RED), ['....', '#.#.', '.#..', '#.#.']);
    assert.deepEqual(shown(GREEN), ['.#.#', '#.#.', '.#.#', '###.']);
    assert.deepEqual(shown(LIGHT), ['####', '####', '####', '####']);
});
