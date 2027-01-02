/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * glMultiDrawArrays and glMultiDrawElements by a program whose context draws on the other side of
 * the rings: their draws arrive there, as on a thread of their own.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';
import { HDC, VERTICES, begin, side } from './two-sides.fixture.js';

const [FIRSTS, COUNTS, INDICES, POINTERS] = [0x3000, 0x3040, 0x3080, 0x30c0];
/** @param {number[]} values */
const words = values=>new Uint8Array(Int32Array.from(values).buffer);

for (const remote of [false, true])
{
    test(`draws of several ranges, ${remote ? 'recorded for another thread' : 'on this thread'}`,
        async t=>{
            const on = await side(remote);
            t.after(on.end);
            await begin(on);
            on.write(FIRSTS, words([0, 3, 6]));
            on.write(COUNTS, words([3, 3, 3]));
            on.write(INDICES, Uint8Array.of(0, 1, 2, 3, 4, 5, 6, 7, 8));
            on.write(POINTERS, words([INDICES, INDICES + 3, INDICES + 6]));
            await on.gl('glVertexPointer', 3, GL.FLOAT, 0, VERTICES);
            await on.gl('glEnableClientState', GL.VERTEX_ARRAY);
            await on.settled();
            const before = on.gpu.stats.draws;
            await on.gl('glMultiDrawArrays', GL.TRIANGLES, FIRSTS, COUNTS, 3);
            await on.gl('glMultiDrawElements', GL.TRIANGLES, COUNTS, GL.UNSIGNED_BYTE, POINTERS, 3);
            assert.equal(await on.gl('glGetError'), GL.NO_ERROR);
            await on.gl('wglSwapBuffers', HDC);
            await on.settled();
            assert.ok(on.gpu.stats.draws > before, 'they are drawn');
            assert.deepEqual(on.said, []);
        });
}
