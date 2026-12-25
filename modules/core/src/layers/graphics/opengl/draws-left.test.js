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

test('a draw left to the host is counted by its reason and makes nothing', async()=>{
    // The ring lies past 2 GB, as a large program's does.
    const block = { words: new Int32Array(8 + (SHADOW.SIZE >> 2)), at: 8 };
    block.words[block.at + (SHADOW.COMMANDS >> 2)] = 0xa0000000;
    block.words[block.at + (GL_BLOCK.ARRAYS >> 2)] = 1;
    block.words[block.at + (SHADOW.COMMAND_BYTES >> 2)] = 0x10000;
    const left = createDrawsLeft();
    const count = left.counter('glDrawElements');
    const args = [GL.TRIANGLES, 9000, GL.UNSIGNED_INT, 0x1000];
    let made = 0;
    const draws = ()=>{
        for (let k = 0; k < 2000; k++)
        {
            count(args, block);
            made++;
        }
    };
    draws();
    const bytes = await bytesMadeIn('opengl/draws-left.js', draws, { interval: 128 });
    assert.ok(bytes < 2048, `${bytes} bytes for 2000 draws`);
    assert.deepEqual(left.report(), { 'glDrawElements: more indices than a record takes':
        { calls: made, elements: made * 9000 } });
});
