/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { heapPerCall } from '../../../../tools/fixtures/allocation.mjs';
import { noteRing } from './note-ring.js';

/** @param {string} what @param {string} who @param {number} first @param {number} second */
const say = (what, who, first, second)=>`${what} ${who} ${first} ${second}`;

test('the last notes are read as text, the oldest first', ()=>{
    const ring = noteRing(3);
    assert.deepEqual(ring.read(say), []);
    ring.note('park', 'main', 0x401000, 1);
    ring.note('hold', 'main');
    assert.deepEqual(ring.read(say), ['park main 4198400 1', 'hold main 0 0']);
    ring.note('schedule', 'e1', 2 ** 40 + 5);
    ring.note('park', 'e2', 7, 8);
    assert.deepEqual(ring.read(say),
        ['hold main 0 0', `schedule e1 ${2 ** 40 + 5} 0`, 'park e2 7 8']);
});

test('a note equal to the last is told from a new one', ()=>{
    const ring = noteRing(3);
    assert.equal(ring.same('park', 'main', 1), false);
    ring.note('park', 'main', 1);
    assert.equal(ring.same('park', 'main', 1), true);
    assert.equal(ring.same('park', 'main', 2), false);
    assert.equal(ring.same('park', 'other', 1), false);
});

test('a note makes no garbage', async()=>{
    const ring = noteRing(16);
    let at = 0;
    assert.ok(await heapPerCall(()=>{
        ring.note(at & 1 ? 'park' : 'hold', 'main', 0x401000 + (at++ & 0xffff), 3);
    }) < 1);
});
