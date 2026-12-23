/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The room of a buffer defined large and then small in one frame, and never again. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { roomy } from '../../cache/testing.fixture.js';
import { GL } from './constants.js';
import { createOpenglRoot } from './root.js';
import { glRun } from './run.fixture.js';

test('a store defined small after a large one of its frame does not keep the large room', ()=>{
    // A level load fills one buffer object with a large store and then with its small last one.
    /** @type {Map<string, number>} */
    const rooms = new Map();
    const root = createOpenglRoot({ run: glRun, model: true, holds(name, length){
        rooms.set(name, length);
        return roomy.api.hold(name, length);
    } });
    const gl = /** @type {any} */ (root.CreateContext({}));
    gl.attach({ width: 8, height: 8, doubleBuffered: true, depthBits: 24 });
    gl.glBindBufferARB(GL.ARRAY_BUFFER, 1);
    root.Swap(gl);
    for (const size of [1 << 20, 4096, 4096])
    {
        gl.glBufferDataARB(GL.ARRAY_BUFFER, size, null, GL.STATIC_DRAW);
    }
    for (let frame = 0; frame < 600; frame++)
    {
        root.Swap(gl);
    }
    assert.deepEqual([...rooms.values()], [4096]);
    gl.glDeleteBuffersARB([1]);
    root.close();
});
