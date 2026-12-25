/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Bitmaps and pattern brushes while the run's memory grows: their pixels lie in the run's cache for
 * the object's life, and a context keeps the pixels it draws into. After the growth none is on a
 * buffer the memory had before (`cache/scratch.js` `renewed`), and what is drawn next lands
 * where what was drawn before is.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { RENEW_MS, createScratches } from '../../cache/scratch.js';
import { painted } from './fixtures.test.js';

const [RED, GREEN, BLUE] = [0x0000ff, 0x00ff00, 0xff0000];
const [SRCCOPY, PATCOPY] = [0x00cc0020, 0x00f00021];

test('a bitmap drawn into and a brush made of one are on the memory\'s buffer after it grew, their'
    + ' pixels as they were, and are drawn with on', async t=>{
    t.mock.timers.enable({ apis: ['setInterval'] });
    const { memory, place } = await createMemory({ memory: { hot: 8 << 20, reserve: 64 << 20 } });
    /** @type {import('../../cache/scratch.js').Held[]} */
    const held = [];
    const scratches = createScratches((_key, length)=>{
        const at = place(length);
        return { bytes: new Uint8Array(memory.buffer, at, length), release: ()=>{}, memory };
    });
    const { fns, gdi } = painted(8, 8, { hold: (name, length)=>{
        const one = scratches.hold(name, length);
        held.push(one);
        return one;
    } });
    const bitmapDc = ()=>{
        const dc = fns.CreateCompatibleDC.handler([0]);
        const bitmap = fns.CreateBitmap.handler([8, 8, 1, 32, 0]);
        fns.SelectObject.handler([dc, bitmap]);
        return { dc, bitmap };
    };
    const { dc } = bitmapDc();
    const tile = bitmapDc();
    fns.SetPixel.handler([tile.dc, 1, 0, BLUE]);
    const brush = fns.CreatePatternBrush.handler([tile.bitmap]);
    fns.SetPixel.handler([dc, 1, 1, RED]);
    fns.IntersectClipRect.handler([dc, 0, 0, 7, 8]);
    const surface = ()=>/** @type {any} */ (gdi.bitmapSurface(dc)).surface;
    const before = surface().bytes.buffer;
    memory.grow(16);
    t.mock.timers.tick(2 * RENEW_MS);
    const now = memory.buffer;
    assert.ok(before !== now);
    assert.ok(held.length >= 3 && held.every(one=>one.bytes.buffer === now));
    assert.equal(fns.GetPixel.handler([dc, 1, 1]), RED);
    assert.ok(surface().bytes.buffer === now);
    fns.SetPixel.handler([dc, 2, 1, GREEN]);
    // Out of itself, over what it reads: told by the bytes being one.
    assert.equal(fns.BitBlt.handler([dc, 2, 1, 2, 1, dc, 1, 1, SRCCOPY]), 1);
    assert.deepEqual([1, 2, 3].map(x=>fns.GetPixel.handler([dc, x, 1])), [RED, RED, GREEN]);
    fns.SelectObject.handler([dc, brush]);
    assert.equal(fns.PatBlt.handler([dc, 0, 0, 8, 8, PATCOPY]), 1);
    assert.deepEqual([0, 1, 2].map(x=>fns.GetPixel.handler([dc, x, 0])), [0, BLUE, 0]);
    fns.SetPixel.handler([dc, 7, 0, RED]);
    assert.equal(new Uint32Array(surface().bytes.buffer, surface().bytes.byteOffset, 8)[7], 0,
        'and the clip it had');
    scratches.releaseAll();
});
