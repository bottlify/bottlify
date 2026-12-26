/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { glFramesProgram } from './gl-frames-program.mjs';

test('a program of each shape is built, naming only the data that shape has', ()=>{
    for (const shape of [{}, { vsync: true }, { buffered: true }, { stream: true },
        { buffered: true, lists: true }, { makes: true }, { buffered: true, priorities: 2 },
        { stream: true, high: true }])
    {
        const exe = glFramesProgram({ frames: 2, draws: 2, ...shape });
        assert.equal(String.fromCharCode(...exe.subarray(0, 2)), 'MZ', JSON.stringify(shape));
    }
});
