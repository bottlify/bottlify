/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread that ends with a context current. wglDeleteContext and wglMakeCurrent refuse a context
 * current on another thread, and one that has ended is none.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';
import { HDC, begin, side, tebOf } from './two-sides.fixture.js';

for (const remote of [false, true])
{
    test('a context current on a thread that ended is another\'s to take and to delete, and its'
        + ` thread's routines write no ring of it, drawn ${remote ? 'by a twin' : 'here'}`,
    async()=>{
        const on = await side(remote, { tebs: true });
        try
        {
            await begin(on);
            /** What the thread's TEB holds. @param {number} thread */
            const words = thread=>on.read(tebOf(thread + 1), 0x1000).join();
            const bare = words(3);
            const context = await on.gl('wglCreateContext', HDC);
            on.calling.thread = 3;
            assert.equal(await on.gl('wglMakeCurrent', HDC, context), 1);
            assert.notEqual(words(3), bare, 'the routines know its ring');
            on.calling.thread = 0;
            assert.equal(await on.gl('wglDeleteContext', context), 0, 'the thread runs');
            on.threadEnds(3);
            assert.equal(words(3), bare, 'whoever has the TEB next has no context');
            on.calling.thread = 4;
            assert.equal(await on.gl('wglMakeCurrent', HDC, context), 1);
            await on.gl('glClear', GL.COLOR_BUFFER_BIT);
            assert.equal(await on.gl('glGetError'), GL.NO_ERROR);
            // The end of a thread with none current is nothing to it.
            on.threadEnds(5);
            assert.equal(await on.gl('wglGetCurrentContext'), context);
            const taken = on.taken();
            assert.equal(await on.gl('wglDeleteContext', context), 1);
            assert.ok(on.taken() < taken, 'its ring is given back');
        }
        finally
        {
            on.end();
        }
    });
}
