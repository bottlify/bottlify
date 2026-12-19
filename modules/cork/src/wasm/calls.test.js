/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { functionReferences } from './calls.js';
import { Body, ValType } from './encoder.js';

/** A body's bytes with its final `end`. @param {Body} b */
const bytesOf = b=>{
    b.byte(0x0b);
    return b.buffer.slice(0, b.length);
};

test('the function indices a body names, past immediates that hold their bytes', ()=>{
    const b = new Body();
    // Immediates whose bytes look like a call: 0x10 and 0x12 inside constants and memargs.
    b.i32const(0x10).i64const(0x12n).drop().drop();
    b.call(300).returnCall(5);
    b.byte(0x28).u32(2).u32(0x10).drop();
    b.byte(0x44).byte(0x10).byte(0x12).byte(0x10).byte(0x12).byte(0).byte(0).byte(0).byte(0x10)
        .drop();
    b.simd(0x0c);
    for (let k = 0; k < 16; k++)
    {
        b.byte(0x10);
    }
    b.drop();
    b.block(ValType.i32).brTable([0x10, 0x12], 0x10).end();
    b.byte(0xd2).u32(70000).drop();
    b.byte(0xfe).u32(0x03).byte(0);
    b.byte(0xfc).u32(0x0a).byte(0).byte(0);
    b.simd(0x54).u32(0).u32(0x12).byte(0x10);
    const body = bytesOf(b);
    /** @type {number[]} */
    const found = [];
    assert.equal(functionReferences(body, found), true);
    assert.deepEqual(found.filter((_, k)=>k % 3 === 2), [300, 5, 70000]);
    for (let k = 0; k < found.length; k += 3)
    {
        assert.ok([0x10, 0x12, 0xd2].includes(body[found[k] - 1]));
    }
    assert.deepEqual(found.filter((_, k)=>k % 3 === 1), [2, 1, 3]);
});

test('a body with an instruction it does not know is not walked', ()=>{
    /** @type {number[]} */
    const found = [];
    assert.equal(functionReferences(new Uint8Array([0x06, 0x40, 0x0b, 0x0b]), found), false);
    assert.equal(functionReferences(new Uint8Array([0xfd, 0xff, 0x7f, 0x0b]), found), false);
});
