/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { heldCalls } from './long-calls.mjs';

const FILE = 'KERNEL32.dll!ReadFile';
const ROOM = 'KERNEL32.dll!VirtualAlloc';

test('a call another executor waited for is told once, and what the engine was at meanwhile', ()=>{
    const calls = [{ name: FILE, at: 1020, ms: 10, later: false },
        { name: ROOM, at: 1000, ms: 20, later: false },
        { name: FILE, at: 9000, ms: 40, later: true }];
    const asked = [{ name: FILE, at: 1005, ms: 26 }, { name: FILE, at: 5000, ms: 30 },
        { name: 'KERNEL32.dll!Sleep', at: 1, ms: 900 }];
    assert.deepEqual(heldCalls({ calls, asked }), [
        { name: ROOM, at: 1000, ms: 20, engineMs: 20, laterMs: 0, busyWith: '' },
        { name: FILE, at: 1005, ms: 26, engineMs: 10, laterMs: 0, busyWith: ROOM },
        { name: FILE, at: 5000, ms: 30, engineMs: 0, laterMs: 0, busyWith: '' },
        { name: FILE, at: 9000, ms: 40, engineMs: 0, laterMs: 40, busyWith: '' }]);
});
