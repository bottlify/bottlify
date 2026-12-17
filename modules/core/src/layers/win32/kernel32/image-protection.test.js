/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver, splitGuestOver } from '../common/guest.fixture.js';
import { imageLayout, sectionProtection } from './image-protection.js';
import { imageHeaders } from './image-protection.fixture.js';

test('a section\'s characteristics give its pages\' protection, writable ones copy-on-write', ()=>{
    const R = 0x40000000;
    const W = 0x80000000;
    const X = 0x20000000;
    const SHARED = 0x10000000;
    assert.deepEqual([0, R, W, R | W, X, R | X, W | X, R | W | X, R | W | SHARED,
        R | W | X | SHARED].map(flags=>sectionProtection(flags >>> 0)),
    [0x01, 0x02, 0x08, 0x08, 0x10, 0x20, 0x80, 0x80, 0x04, 0x40]);
});

test('an image\'s pages are its headers read-only, its sections by theirs, a gap closed', ()=>{
    const headers = imageHeaders(0x5000, [[0x1000, 0x1000, 0x60000020],
        [0x3000, 0x1800, 0xc0000040]]);
    const layout = imageLayout(splitGuestOver(headers, 4, [1, 63, 130, 394]), 0);
    assert.deepEqual(layout, { size: 0x5000, runs: [
        { from: 0, to: 0x1000, protect: 0x02 },
        { from: 0x1000, to: 0x2000, protect: 0x20 },
        { from: 0x2000, to: 0x3000, protect: 0x01 },
        { from: 0x3000, to: 0x5000, protect: 0x08 },
    ] });
    assert.equal(imageLayout(guestOver(new Uint8Array(64)), 0), null, 'no headers, no image');
});

test('a sparse image needs runs only at section boundaries, later sections win', ()=>{
    const size = 0xfff00000;
    const bytes = imageHeaders(size, [
        [0x80000000, 0x5000, 0x60000020],
        [0x80001000, 0x2000, 0xc0000040],
        [0x1000, 0x800, 0x40000000],
        [0xffeff000, 0x4000, 0x40000000],
    ]);
    const result = imageLayout(guestOver(bytes), 0);
    assert.deepEqual(result, { size, runs: [
        { from: 0, to: 0x2000, protect: 2 },
        { from: 0x2000, to: 0x80000000, protect: 1 },
        { from: 0x80000000, to: 0x80001000, protect: 0x20 },
        { from: 0x80001000, to: 0x80003000, protect: 8 },
        { from: 0x80003000, to: 0x80005000, protect: 0x20 },
        { from: 0x80005000, to: 0xffeff000, protect: 1 },
        { from: 0xffeff000, to: size, protect: 2 },
    ] });
});
