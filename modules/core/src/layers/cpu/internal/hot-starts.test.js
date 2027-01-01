/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHotStarts } from './hot-starts.js';

const START = 0x1000, OTHER = 0x2000, SLOTS = 1 << 16;

/** @param {number} threshold */
function machine(threshold){
    const counts = new Uint8Array(SLOTS);
    const hot = createHotStarts(counts, threshold);
    /** A start jumped to so many times, as the interpreter counts it: when it was a candidate.
     * @param {number} address @param {number} times */
    const jump = (address, times)=>{
        for (let i = 1; i <= times; i++)
        {
            const count = ++counts[address >>> 2];
            if (count >= threshold && (count & count - 1) === 0 && hot.still(address))
            {
                return i;
            }
        }
        return 0;
    };
    return { hot, jump, counts };
}

test('a start hot in one slice is a candidate once it is hot in a later one too', ()=>{
    const { hot, jump, counts } = machine(64);
    assert.equal(jump(START, 500), 0, 'a burst of one slice');
    assert.equal(jump(OTHER, 63), 0);
    hot.next();
    assert.ok(counts[START >>> 2] > 0, 'a start that ran is counted as one that did');
    hot.next();
    assert.equal(jump(OTHER, 1), 0, 'hot for the first time');
    assert.ok(jump(START, 64) > 0);
});

test('a start past 4 GiB is met again as any other', ()=>{
    const hot = createHotStarts(new Uint8Array(SLOTS), 64);
    assert.equal(hot.still(0x140001000), false);
    hot.next();
    assert.equal(hot.still(0x140001000), true);
});

test('of a slice\'s hot starts the first is the first in the next, wherever that begins', ()=>{
    const { hot, jump } = machine(64);
    /** Turns of a loop until one of its starts is a candidate. @param {number[]} starts */
    const candidate = starts=>{
        for (let turn = 0; turn < 64; turn++)
        {
            for (const start of starts)
            {
                if (jump(start, 1) > 0)
                {
                    return start;
                }
            }
        }
        return 0;
    };
    assert.equal(candidate([START, OTHER]), 0);
    hot.next();
    assert.equal(candidate([OTHER, START]), START);
});

test('one at work the whole of a long slice does not wait for the next', ()=>{
    const { jump } = machine(64);
    const waited = jump(START, 1e5);
    assert.ok(waited > 60 * 64 && waited <= 64 * 64, `${waited} jumps`);
});

test('hot before the counts were halved is hot for the first time after', ()=>{
    const { hot, jump } = machine(64);
    jump(START, 64);
    hot.forget();
    hot.next();
    assert.equal(jump(START, 64), 0);
    hot.next();
    assert.ok(jump(START, 64) > 0);
});

test('a threshold under the usual one asks for code at once', ()=>{
    assert.equal(machine(32).jump(START, 100), 32);
});

test('a candidate that runs on is told of at every power of two after, as before', ()=>{
    const { hot, jump, counts } = machine(64);
    jump(START, 64);
    hot.next();
    jump(START, 64);
    assert.equal(counts[START >>> 2], 64);
    assert.equal(jump(START, 100), 64);
    assert.equal(counts[START >>> 2], 128);
});
