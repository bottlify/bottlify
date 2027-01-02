/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Pens wider than a pixel, as the pixels they cover. The first four are the shapes whose
 * pictures have Windows' own hashes in Wine's dib.c, "wide pen" and those after it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGdiDrawing, letGo } from './drawing.fixture.js';
import { createSurface } from './surface.js';
import { nibOf, strokeFigures } from '../../win32/gdi32/wide.js';

const GEOMETRIC = 0x10000;
const [SQUARE, FLAT, BEVEL, MITER] = [0x100, 0x200, 0x1000, 0x2000];
const [PS_SOLID, DASH, DOT] = [0, 1, 2];
const PS_INSIDEFRAME = 6;
const [BS_NULL, BS_HATCHED] = [1, 2];
const HS_VERTICAL = 1;
const [TRANSPARENT, R2_COPYPEN, R2_XORPEN] = [1, 13, 7];
const RED = 0x0000ff;
const [HDC, PEN, BRUSH] = [0x1000, 8, 12];

/** @param {number} width @param {number} [extended] @param {object} [more] */
const penOf = (width, extended, more = {})=>({ style: (extended ?? PS_SOLID) & 0xf, width,
    color: RED, extended, ...more });
/** @typedef {ReturnType<typeof penOf> & { miterLimit?: number }} Pen */

/**
 * A context of the product's over a surface, its pen and its brush the calls' own.
 *
 * @param {ReturnType<typeof createSurface>} surface @param {number} [rop2]
 */
const contextOn = (surface, rop2 = R2_COPYPEN)=>{
    const objects = new Map();
    const drawing = createGdiDrawing({ objects: { get: (/** @type {number} */ handle)=>
        objects.get(handle) ?? null } });
    const { state } = /** @type {any} */ (drawing.bind(HDC, surface));
    Object.assign(state, { pen: PEN, brush: BRUSH, rop2, bkMode: TRANSPARENT });
    /** @param {Pen} pen */
    const select = pen=>{
        objects.set(PEN, { type: 'pen', attributes: pen });
        objects.set(BRUSH, { type: 'brush', attributes: { style: BS_NULL } });
        state.miterLimit = pen.miterLimit ?? 10;
    };
    return {
        letGo: ()=>letGo(drawing),
        /** @param {{ x: number, y: number }[]} points @param {Pen} pen */
        polyline(points, pen){
            select(pen);
            drawing.moveToEx(HDC, points[0].x, points[0].y);
            assert.equal(drawing.strokeTo(HDC, points.slice(1)), true);
        },
        /** @param {'rectangle' | 'ellipse'} what @param {number[]} box @param {Pen} pen */
        figure(what, [left, top, right, bottom], pen){
            select(pen);
            assert.equal(drawing[what](HDC, left, top, right, bottom), true);
        },
    };
};

/**
 * What a draw covers, a row of the surface as a string.
 *
 * @param {number} width @param {number} height
 * @param {(on: ReturnType<typeof contextOn>) => void} draw
 * @returns {string[]}
 */
const covered = (width, height, draw)=>{
    const surface = createSurface({ width, height });
    const on = contextOn(surface);
    draw(on);
    on.letGo();
    return Array.from({ length: height }, (_, y)=>Array.from({ length: width }, (__, x)=>
        (surface.read(x, y) === 0 ? '.' : '#')).join(''));
};
/** @param {number[][]} points */
const at = points=>points.map(([x, y])=>({ x, y }));

test('a flat mitred pen covers half its width either side and its corners whole', ()=>{
    const corner = at([[1, 2], [6, 2], [6, 7]]);
    const picture = ['..........', '.#######..', '.#######..', '.#######..', '.....###..',
        '.....###..', '.....###..', '..........'];
    assert.deepEqual(covered(10, 8, on=>
        on.polyline(corner, penOf(3, GEOMETRIC | FLAT | MITER))), picture);
    // A point given twice turns nothing.
    assert.deepEqual(covered(10, 8, on=>
        on.polyline(at([[1, 2], [6, 2], [6, 2], [6, 7]]),
            penOf(3, GEOMETRIC | FLAT | MITER))), picture);
    assert.deepEqual(covered(5, 6, on=>
        on.polyline(at([[0, 3], [5, 3]]), penOf(4, GEOMETRIC | FLAT))),
    ['.....', '#####', '#####', '#####', '#####', '.....'], 'an even width has more above');
});

test('a square cap reaches half a width further and a bevel cuts the corner', ()=>{
    assert.deepEqual(covered(12, 11, on=>
        on.polyline(at([[3, 3], [8, 3], [8, 8]]), penOf(6, GEOMETRIC | SQUARE | BEVEL))),
    ['########....', '#########...', '##########..', '###########.', '###########.',
        '###########.', '.....######.', '.....######.', '.....######.', '.....######.',
        '.....######.']);
});

test('a miter past the limit is a bevel', ()=>{
    /** @param {number} miterLimit */
    const reach = miterLimit=>covered(60, 12, on=>on.polyline(at([[1, 3], [30, 6],
        [1, 9]]), penOf(3, GEOMETRIC | FLAT | MITER, { miterLimit }))).map(row=>
        row.lastIndexOf('#')).reduce((a, b)=>Math.max(a, b));
    // The turn's tip is 1 / sin(half the angle between the lines) half widths out: 9.7.
    assert.equal(reach(10), 44);
    assert.ok(reach(9) <= 31);
});

test('CreatePen\'s wide pen is round, a line to where it is a dot', ()=>{
    const disc = ['..###..', '.#####.', '#######', '#######', '#######', '.#####.', '..###..'];
    assert.deepEqual(covered(7, 7, on=>on.polyline(at([[3, 3], [3, 3]]), penOf(7))),
        disc);
    assert.deepEqual(covered(11, 7, on=>on.polyline(at([[7, 3], [3, 3]]), penOf(7))),
        disc.map(row=>row.slice(0, 4) + row[3].repeat(4) + row.slice(4)));
    assert.deepEqual(covered(7, 7, on=>on.polyline(at([[3, 3], [3, 3]]),
        penOf(7, GEOMETRIC | FLAT))), new Array(7).fill('.......'), 'flat ends cover nothing');
});

test('dashes are as long as the pen is wide, and go on round a corner', ()=>{
    assert.deepEqual(covered(18, 2, on=>on.polyline(at([[0, 1], [18, 1]]),
        penOf(2, GEOMETRIC | FLAT | DASH))), new Array(2).fill('######..######..##'));
    assert.deepEqual(covered(12, 8, on=>on.polyline(at([[0, 1], [8, 1], [8, 8]]),
        penOf(3, GEOMETRIC | FLAT | MITER | DOT))),
    ['###...####..', '###...####..', '###...##....', '............', '............',
        '.......###..', '.......###..', '.......###..']);
    // A table of its own is in pixels, and an odd one takes turns the next time round.
    const pen = penOf(1, GEOMETRIC | FLAT | 7, { entries: [3, 1, 2] });
    assert.deepEqual(covered(12, 1, on=>on.polyline(at([[0, 0], [12, 0]]), pen)),
        ['###.##...#..']);
});

test('a dashed line of millions of pixels is what the clip shows of it, dash by dash', ()=>{
    const nib = /** @type {import('../../win32/gdi32/wide.js').Nib} */ (nibOf({ width: 3,
        extended: GEOMETRIC | FLAT | MITER | DASH }));
    const clip = { left: 0, top: 0, right: 40, bottom: 30 };
    for (const [from, to] of [[[-30_000_001, 7], [20_000_000, 9]], [[9, 9_000_000], [30, -50]],
        [[20, 10], [20_000_000, 11]]])
    {
        assert.ok(strokeFigures(at([from, to]), false, nib, clip).length < 60);
    }
    // And what is left out is out of sight: against a surface that the whole line is on.
    const [LEFT, TOP] = [750, 350];
    for (let turn = 0; turn < 60; turn++)
    {
        const points = at([[-700 + turn * 9, 40 - turn], [600 - turn * 7, turn], [20, 500 + turn],
            [turn, -300]]);
        const pen = penOf(1 + turn % 6, GEOMETRIC | FLAT | (turn % 2 ? MITER : BEVEL)
            | 1 + turn % 4);
        const whole = covered(1400, 950, on=>on.polyline(points.map(({ x, y })=>
            ({ x: x + LEFT, y: y + TOP })), pen));
        assert.deepEqual(covered(40, 30, on=>on.polyline(points, pen)),
            whole.slice(TOP, TOP + 30).map(row=>row.slice(LEFT, LEFT + 40)), `turn ${turn}`);
    }
});

test('a stroke that crosses itself takes a pixel once', ()=>{
    const surface = createSurface({ width: 12, height: 12 });
    const pen = penOf(3);
    contextOn(surface, R2_XORPEN).polyline(at([[2, 2], [9, 9], [2, 9], [9, 2]]), pen);
    const [x, y] = [5, 5];
    assert.equal(surface.read(x, y), 0xff0000);
    assert.equal(surface.read(9, 9), 0xff0000, 'where it turns');
});

test('a hatched ink paints its lines, and its gaps are left', ()=>{
    const surface = createSurface({ width: 32, height: 3 });
    contextOn(surface).polyline(at([[1, 1], [31, 1]]), penOf(1, GEOMETRIC | FLAT,
        { brushStyle: BS_HATCHED, hatch: HS_VERTICAL, color: 0x123456 }));
    const inked = Array.from({ length: 32 }, (_, x)=>x).filter(x=>surface.read(x, 1) !== 0);
    assert.ok(inked.length === 3 || inked.length === 4, `${inked}`);
    assert.ok(inked.every((x, k)=>surface.read(x, 1) === 0x563412
        && (k === 0 || x - inked[k - 1] === 8)), `a line in eight pixels: ${inked}`);
});

test('a figure\'s outline is as wide as its pen, inside the box with PS_INSIDEFRAME', ()=>{
    const box = [2, 2, 9, 9];
    const outline = covered(11, 11, on=>on.figure('rectangle', box,
        penOf(3, GEOMETRIC | MITER)));
    assert.deepEqual(outline, ['...........', ...new Array(3).fill('.#########.'),
        ...new Array(3).fill('.###...###.'), ...new Array(3).fill('.#########.'),
        '...........']);
    const inside = penOf(3, GEOMETRIC | MITER | PS_INSIDEFRAME);
    assert.deepEqual(covered(11, 11, on=>on.figure('rectangle', box, inside)),
        ['...........', '...........', ...new Array(3).fill('..#######..'), '..###.###..',
            ...new Array(3).fill('..#######..'), '...........', '...........']);
    const ring = covered(23, 23, on=>on.figure('ellipse', [1, 1, 22, 22], inside));
    assert.deepEqual([ring[0], ring[22]], ['.'.repeat(23), '.'.repeat(23)]);
    assert.equal(ring[11], `.###${'.'.repeat(15)}###.`);
    assert.deepEqual(ring, [...ring].reverse(), 'the same upside down');
    assert.equal(nibOf({ width: 1, extended: GEOMETRIC }), null, 'a pixel wide it is a plain line');
});
