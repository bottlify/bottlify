/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LocalTypes } from './encoder.js';
import { numberLocals } from './numbering.js';
import { ValType } from './types.js';

const { i32, i64, v128 } = ValType;

/** @param {number[]} types @param {number[]} code @param {number} [params] */
function numbered(types, code, params = 1){
    const locals = new LocalTypes();
    types.forEach(type=>locals.push(type));
    const body = Uint8Array.from(code);
    numberLocals(params, locals, body, body.length);
    return { types: Array.from({ length: locals.length }, (_, k)=>locals.at(k)),
        code: Array.from(body) };
}

test('the locals named most come first, by the bytes of each, and those never named go', ()=>{
    // 1 once, 2 never, 3 twice as an i64, 4 twice, 5 five times a vector.
    const names = [0, 1, 3, 3, 4, 4, 5, 5, 5, 5, 5];
    const { types, code } = numbered([i32, i32, i64, i32, v128],
        names.flatMap(local=>[0x20, local]));
    assert.deepEqual(types, [i32, v128, i32, i64], 'weights 8, 5, 4 and 4');
    assert.deepEqual(code.filter((_, k)=>k % 2 === 1), [0, 3, 4, 4, 1, 1, 2, 2, 2, 2, 2]);
});

test('what only looks like a local is let be: constants, accesses, depths and lanes', ()=>{
    const between = [
        [0x41, 0xa0, 0x20], // i32.const
        [0x42, 0xa1, 0xa2, 0x20], // i64.const
        [0x43, 0x20, 0x02, 0x21, 0x02], [0x44, 0x20, 2, 0x21, 2, 0x22, 2, 0x20, 2], // floats
        [0x28, 0x02, 0x20], [0x28, 0x42, 0x00, 0x20], // i32.load, of a memory named too
        [0x0e, 0x02, 0x20, 0x21, 0x22], // br_table
        [0x10, 0x20], [0x11, 0x20, 0x21], [0x23, 0x20], [0x02, 0x40, 0x0c, 0x20, 0x0b],
        [0xfc, 0x0a, 0x00, 0x00], [0xfc, 0x02], // memory.copy, trunc_sat
        [0xfd, 0x0c, ...new Array(16).fill(0x20)], [0xfd, 0x15, 0x20], // v128.const, a lane
        [0xfd, 0x54, 0x00, 0x20, 0x21], [0xfd, 0xae, 0x01], // load8_lane, i32x4.add
        [0xfe, 0x03, 0x20], [0xfe, 0x10, 0x02, 0x20], // atomic.fence, i32.atomic.load
    ];
    for (const one of between)
    {
        const { types, code } = numbered([i32, i32], [0x20, 2, ...one, 0x21, 2]);
        assert.deepEqual(types, [i32]);
        assert.deepEqual(code, [0x20, 1, ...one, 0x21, 1]);
    }
});

test('no place in the code moves: a number of two bytes stays one of two, if a small one', ()=>{
    const types = new Array(200).fill(i32);
    // 150 named most of all, 3 and 4 once each.
    const far = [0x20, 0x96, 0x01];
    const { types: kept, code } = numbered(types, [...far, ...far, ...far, 0x20, 3, 0x20, 4]);
    assert.equal(kept.length, 3);
    assert.deepEqual(code.slice(0, 3), [0x20, 0x83, 0x00]);
    assert.deepEqual(code.slice(9), [0x20, 1, 0x20, 2]);
});

test('an opcode it does not know is an error, not a guess at its length', ()=>{
    assert.throws(()=>numbered([i32], [0x20, 1, 0xff]), /no such opcode/);
});
