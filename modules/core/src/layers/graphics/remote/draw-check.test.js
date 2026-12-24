/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDrawCheck } from './draw-check.js';
import { portOver } from '../../memory/pointers.fixture.js';

test('a draw is stale where guest memory holds bytes the played side was not sent', ()=>{
    const memory = new Uint8Array(0x4000);
    const guest = portOver(memory);
    const check = createDrawCheck(guest);
    memory.fill(7, 0x0ff0, 0x1010);
    check.sent(0x0ff0, 0x20);
    check.drew(0x0ff0, 0x20, { buffer: 32 });
    assert.equal(check.figures().stale, 0, 'what was sent, across a page');
    memory[0x1004] = 9;
    check.drew(0x1000, 0x10, { buffer: 32 });
    const figures = check.figures();
    assert.equal(figures.stale, 1);
    assert.equal(figures.staleBytes, 1);
    assert.deepEqual(figures.samples[0], { buffer: 32, address: 0x1000, length: 0x10, stale: 1,
        first: 4, page: '1' });
    check.drew(0x2000, 8, {});
    assert.equal(check.figures().unknownBytes, 8, 'never sent: not compared');
});

test('the check counts the bytes sent that the played side had as they are', ()=>{
    const memory = new Uint8Array(0x4000);
    const check = createDrawCheck(portOver(memory));
    check.sent(0x0f00, 0x200);
    assert.deepEqual([check.figures().sentBytes, check.figures().sentAgain], [0x200, 0],
        'the first time none was there, zeros too');
    memory.fill(5, 0x1000, 0x1010);
    check.sent(0x0f00, 0x300);
    assert.deepEqual([check.figures().sentBytes, check.figures().sentAgain],
        [0x500, 0x200 - 0x10], 'all but what was written and what is new');
});

test('a 64-bit process\'s pages past 4 GiB are their own, not those of their low dword', ()=>{
    const base = 2 ** 32;
    const memory = new Uint8Array(0x2000);
    const check = createDrawCheck(portOver(memory, {}, 8, base));
    memory.fill(7, 0, 0x2000);
    check.sent(base + 0x1000, 0x10);
    check.drew(base + 0x1000, 0x10, {});
    assert.deepEqual([check.figures().stale, check.figures().unknownBytes], [0, 0], 'sent there');
    memory[0x1004] = 9;
    check.drew(base + 0x1000, 0x10, { buffer: 1 });
    assert.equal(check.figures().samples[0].page, '100001', 'the page by its whole number');
});

test('the draw checker reads split pages without joining the draw', ()=>{
    const memory = new Uint8Array(0x5000);
    const check = createDrawCheck(portOver(memory, { window(at, length){
        assert.ok((at & 0xfff) + length <= 0x1000);
        return memory.subarray(at, at + length);
    } }));
    check.sent(0xffd, 0x3002);
    memory[0x2010] = 7;
    memory[0x3ffe] = 5;
    check.drew(0xffd, 0x3005, {});
    assert.equal(check.figures().staleBytes, 2);
    assert.equal(check.figures().unknownBytes, 3);
    assert.equal(check.figures().samples[0].first, 0x1013);
});
