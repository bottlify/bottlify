/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * check-code-width.mjs's reading of one file: which writes put code into the guest, and which
 * of them say for which width. The sweep over core is the check itself.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { placesIn } from './check-code-width.mjs';

/** A library's maker, which reads a width for something else, around what a test gives. */
const within = (/** @type {string} */ body)=>`function createThread(deps){
    const other = deps.guest.pointerSize;
    ${body}
}`;
const told = (/** @type {string} */ body)=>placesIn(within(body))
    .map(({ where, said })=>`${where} ${said}`);

test('a loop placed by a function that reads no width is a place that does not say it', ()=>{
    // winmm's notice thread as it was: i386 in a 64-bit process, a fault at the first notice.
    assert.deepEqual(told(`const start = ()=>{
        const code = deps.allocate(LOOP_BYTES);
        deps.guest.setBytes(code, loopCode(stub, code));
    };`), ['start false']);
});

test('one that reads the width itself, or stands in a function that does, says it', ()=>{
    assert.deepEqual(told(`const start = ()=>{
        deps.guest.setBytes(at, jobLoopCode(stub, 5, deps.guest.pointerSize));
    };`), ['start true']);
    assert.deepEqual(told(`const placed = ()=>{
        const make = host.long ? longCode : shortCode;
        const place = ()=>guest.setBytes(at, make.code);
    };`), ['place true']);
});

test('code is known by the bytes written out, in the call or in what it names', ()=>{
    assert.deepEqual(told(`const hook = ()=>{
        guest.writeBytes(at, Uint8Array.of(0x58, 0x51, 0x50, 0xe9, 0x00, 0x8b));
    };`), ['hook false']);
    assert.deepEqual(placesIn(`const THUNK = [0x8b, 0x44, 0x24, 0x04, 0xc2, 0x04];
        const hook = ()=>guest.setBytes(at, THUNK);`).map(({ where })=>where), ['hook']);
});

test('bytes that are data are no place', ()=>{
    assert.deepEqual(told(`const write = ()=>{
        guest.setBytes(at, encode(text));
        guest.setBytes(at, new Uint8Array(8));
        guest.setBytes(at, Uint8Array.of(0x89, 0x50, 0x4e, 0x47));
        guest.set32(at, code);
    };`), []);
});
