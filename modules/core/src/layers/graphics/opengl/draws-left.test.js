/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesMadeIn } from './allocation-by-file.fixture.js';
import { GL } from './constants.js';
import { createDrawsLeft } from './draws-left.js';
import { GL_BLOCK, SHADOW } from '../seam/block.js';

const BLOCK = 0x90000000 | 0;

test('a draw left to the host is counted by its reason and makes nothing', async()=>{
    // The words lie past 2 GB, as a large program's do.
    const words = new Map([[SHADOW.COMMANDS, 0xa0000000], [GL_BLOCK.ARRAYS, 1],
        [SHADOW.COMMAND_BYTES, 0x10000], [SHADOW.COMMAND_HEAD, 0]]);
    const guest = { i32: (/** @type {number} */ at)=>(words.get(at - BLOCK) ?? 0) | 0 };
    const left = createDrawsLeft();
    const count = left.counter('glDrawElements');
    const args = [GL.TRIANGLES, 20_000, GL.UNSIGNED_INT, 0x1000];
    let made = 0;
    const draws = ()=>{
        for (let k = 0; k < 2000; k++)
        {
            count(args, guest, BLOCK);
            made++;
        }
    };
    draws();
    const bytes = await bytesMadeIn('opengl/draws-left.js', draws, { interval: 128 });
    assert.ok(bytes < 2048, `${bytes} bytes for 2000 draws`);
    assert.deepEqual(left.report(), { 'glDrawElements: more indices than a record takes':
        { calls: made, elements: made * 20_000 } });
});

test('a ring played since the routine found it full is told as full', ()=>{
    const words = new Map([[SHADOW.COMMANDS, 0x1000], [GL_BLOCK.ARRAYS, 1],
        [SHADOW.COMMAND_BYTES, 0x10000], [SHADOW.COMMAND_HEAD, 0]]);
    const guest = { i32: (/** @type {number} */ at)=>words.get(at - 0x2000) ?? 0 };
    const left = createDrawsLeft();
    const count = left.counter('glDrawElements');
    count([GL.TRIANGLES, 300, GL.UNSIGNED_INT, 0x1000], guest, 0x2000);
    words.set(SHADOW.COMMAND_HEAD, 64);
    count([GL.TRIANGLES, 300, GL.UNSIGNED_INT, 0x1000], guest, 0x2000);
    assert.deepEqual(left.report(), { 'glDrawElements: the ring full': { calls: 1, elements: 300 },
        'glDrawElements: not known': { calls: 1, elements: 300 } });
});
