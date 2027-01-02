/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LONG_CALL_MS, createLongCalls } from './long-calls.js';

const FILE = 'KERNEL32.dll!ReadFile';
const ROOM = 'KERNEL32.dll!VirtualAlloc';

test('a call is kept from eight milliseconds on, by what held it; one made to wait is not', ()=>{
    const calls = createLongCalls();
    calls.worked(ROOM, 100, LONG_CALL_MS - 0.1);
    calls.waited(FILE, 300, 40, 3);
    calls.worked(ROOM, 100, LONG_CALL_MS);
    for (const name of ['USER32.dll!GetMessageA', 'KERNEL32.dll!SleepEx', 'WS2_32.dll!select',
        'USER32.dll!MsgWaitForMultipleObjects'])
    {
        calls.waited(name, 200, 500, 1);
    }
    // The engine at work in one is no wait of the program's.
    calls.waited('USER32.dll!GetMessageA', 400, 9, 9);
    assert.deepEqual(calls.list(), [{ name: FILE, at: 300, ms: 40, engineMs: 3 },
        { name: ROOM, at: 100, ms: 8, engineMs: 8 },
        { name: 'USER32.dll!GetMessageA', at: 400, ms: 9, engineMs: 9 }]);
});

test('the last ones are kept, and all are counted', ()=>{
    const calls = createLongCalls(4);
    for (let k = 0; k < 10; k++)
    {
        calls.worked(ROOM, k, 10);
    }
    assert.deepEqual(calls.list().map(({ at })=>at).sort(), [6, 7, 8, 9]);
    assert.equal(calls.count(), 10);
});
