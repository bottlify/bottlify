/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { messageParams, numberOf, paramsOf, withParams } from './message.js';

/** A quadword of a program's own, past what a number holds. */
const QUAD = 0x7ff8_1234_5678_9abdn;

test('a 32-bit message\'s parameters are their dwords, unsigned', ()=>{
    assert.deepEqual(messageParams(-1, 0x90000000 | 0, 4),
        { wParam: 0xffffffff, lParam: 0x90000000 });
});

test('a 64-bit one\'s are whole: a WPARAM unsigned, an LPARAM by its sign', ()=>{
    assert.deepEqual(messageParams(0x140001000, 0x90000000, 8),
        { wParam: 0x140001000, lParam: 0x90000000 });
    assert.deepEqual(messageParams(-1, -1, 8), { wParam: 0xffffffff, lParam: -1 },
        'a dword of the engine\'s own is a UINT where it goes as a WPARAM');
});

test('a value no number holds is its dword here, and goes on to the program as it came', ()=>{
    const message = messageParams(QUAD, 5, 8);
    assert.deepEqual([message.wParam, message.lParam], [0x56789abd, 5]);
    assert.deepEqual(paramsOf(message), [QUAD, 5]);
    assert.deepEqual(paramsOf(messageParams(1, 2, 8)), [1, 2]);
});

test('a parameter replaced on the way takes the place of what came', ()=>{
    const message = { ...messageParams(QUAD, QUAD, 8), hwnd: 3 };
    const changed = withParams(message, { lParam: 0x200000 });
    assert.deepEqual([changed.hwnd, changed.lParam], [3, 0x200000]);
    assert.deepEqual(paramsOf(changed), [QUAD, 0x200000]);
    assert.deepEqual(paramsOf(withParams(messageParams(1, 2, 8), { wParam: 7 })), [7, 2]);
});

test('an answer no number holds is its dword to a caller that counts with it', ()=>{
    assert.deepEqual([numberOf(QUAD), numberOf(0x90000000n), numberOf(0x140001000)],
        [0x56789abd, 0x90000000 | 0, 0x140001000]);
});
