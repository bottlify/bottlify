/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { threadWindow } from './thread-window.mjs';

test('a window says a thread\'s priority and how often it was raised in it', ()=>{
    const before = { at: 0, threadTimes: { main: [0, 0, 0, 0, 0, 0, 8, 0],
        loader: [0, 0, 0, 0, 0, 0, 7, 2] } };
    const row = { at: 1000, frames: 10, threadTimes: { main: [9e6, 900, 0, 0, 0, 50, 8, 0],
        loader: [1e6, 60, 900, 0, 0, 0, 7, 5], late: [1e6, 40, 0, 0, 0, 0, 10, 1] } };
    const lines = threadWindow(before, row);
    assert.match(lines[1], /main .* p8 raised 0$/);
    assert.match(lines[2], /loader .* p7 raised 3$/, 'those of the window, not of the run');
    assert.match(lines[3], /late .* p10 raised 1$/, 'one made in the window');
    const untimed = { at: 1000, frames: 10,
        threadTimes: { main: [9e6, 900, 0, 0, null, 50, 8, 0] } };
    assert.match(threadWindow({ at: 0 }, untimed)[1], / not measured +5 /, 'its host calls');
    const old = { at: 1000, frames: 10, threadTimes: { main: [9e6, 900, 0, 0, 0, 50] } };
    assert.doesNotMatch(threadWindow({ at: 0 }, old)[1], /raised/, 'a series from before has none');
});
