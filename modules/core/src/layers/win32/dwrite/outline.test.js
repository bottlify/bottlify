/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ByteRange } from '../../../system/byte-range.js';
import { trackedRun } from '../../../system/byte-range.fixture.js';
import { splitGuestOver, testRange } from '../common/guest.fixture.js';
import { GuestFont } from './sfnt.js';
import { glyphTables } from './outline.fixture.js';
import { outlinesOf, rasterize } from './outline.js';
import { liesIn } from '../../../system/buffer-now.js';

test('a glyph\'s outline is read from glyf, a composite\'s as its components moved', ()=>{
    const outline = outlinesOf(glyphTables());
    assert.deepEqual(outline(0), [[{ x: 0, y: 0, on: true }, { x: 1000, y: 0, on: true },
        { x: 1000, y: 1000, on: true }, { x: 0, y: 1000, on: true }]]);
    assert.deepEqual(outline(1)[0].map(point=>point.x), [2000, 3000, 3000, 2000]);
    assert.deepEqual(outline(2), [], 'past the glyphs, nothing');
});

test('a glyph drawn at a size covers the pixels its outline does, above the baseline', ()=>{
    // 10 pixels to the em: the square is 10 x 10 pixels, its bottom on the baseline.
    const drawn = rasterize(outlinesOf(glyphTables())(0), 10 / 1000, testRange());
    assert.equal(drawn.left, 0);
    assert.equal(drawn.top, -10, 'ten pixels above the baseline');
    const at = (/** @type {number} */ x, /** @type {number} */ y)=>
        drawn.coverage[(y - drawn.top) * drawn.width + (x - drawn.left)];
    assert.equal(at(5, -5), 255, 'inside');
    assert.equal(at(0, -10), 255, 'its corner pixel');
    assert.equal(at(10, -5) ?? 0, 0, 'past its right side');
    const inked = [...drawn.coverage].filter(value=>value > 0).length;
    assert.equal(inked, 100, 'ten by ten');
    assert.deepEqual(rasterize([], 1, testRange()), { left: 0, top: 0, width: 0, height: 0,
        coverage: new Uint8Array(0) }, 'no outline, nothing drawn');
});

test('raster coverage reuses one placement and clears counts between glyphs', async()=>{
    const run = await trackedRun();
    const work = new ByteRange(run);
    const outline = outlinesOf(glyphTables());
    const first = rasterize(outline(0), 0.02, work);
    assert.ok(liesIn(first.coverage, run.memory));
    const next = rasterize(outline(1), 0.01, work);
    assert.equal(next.coverage.byteOffset, first.coverage.byteOffset);
    assert.equal(next.coverage.length, 121);
    assert.equal(next.coverage[10], 0);
    assert.equal(run.count(), 1);
    work.dispose();
    run.close();
});

test('encoded flags span contours and frames without coordinate buffers', ()=>{
    /** @type {Map<string, import('./sfnt.js').FontBytes>} */
    const tables = glyphTables();
    const memory = new Uint8Array(128);
    const guest = splitGuestOver(memory, 4, [17, 33, 37, 43]);
    guest.view = ()=>assert.fail('read fields directly');
    const g = 16;
    // Two contours, two instructions, three repeated (+x, -y) deltas,
    // a point with only a +y, then a point with a signed word for x.
    memory.set([0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 4, 0, 2, 0, 0,
        0x1f, 2, 0x34, 0x21, 1, 2, 3, 0xff, 0xfe, 4, 5, 6, 8], g);
    tables.set('glyf', new GuestFont(guest, g, 52));
    const read = outlinesOf(tables);
    assert.deepEqual(read(0), [
        [{ x: 1, y: -4, on: true }, { x: 3, y: -9, on: true }],
        [{ x: 6, y: -15, on: true }, { x: 6, y: -7, on: false },
            { x: 4, y: -7, on: true }],
    ]);
    memory[g + 19] = 9;
    assert.deepEqual(read(0), [], 'too many flags');
    memory[g + 19] = 2;
    memory[g + 20] = 1;
    memory[g + 21] = 1;
    assert.deepEqual(read(0), [], 'deltas must fit this glyph');
});

test('curved contours close independently and an opposite winding cuts a hole', ()=>{
    const point = (/** @type {number} */ x, /** @type {number} */ y, on = false)=>({ x, y, on });
    const round = [point(0, 0), point(4, 0), point(4, 4), point(0, 4)];
    const hole = [point(1, 1, true), point(1, 3, true), point(3, 3, true), point(3, 1, true)];
    const drawn = rasterize([round, hole], 1, testRange());
    // Six samples hit each corner. At x = 1.125 the topmost sample
    // lies on the curve, so the adjacent edge pixel gets all sixteen.
    assert.deepEqual([...drawn.coverage], [
        96, 255, 255, 96, 0,
        255, 0, 0, 255, 0,
        255, 0, 0, 255, 0,
        96, 255, 255, 96, 0,
        0, 0, 0, 0, 0,
    ]);
    assert.deepEqual(round[0], point(0, 0));
});
