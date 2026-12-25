/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The runtime's functions of a number's bits against what Microsoft's MSVCR120
 * answered. That the guest's code is this JavaScript is `long.test.js`'s to hold.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as bits from './inguest-bits.js';

/** The function, its number, by how much where it takes that, and the answer. */
const ANSWERS = `
    _rotl 12345678 0 12345678
    _rotr 12345678 0 12345678
    _rotl 12345678 7 1a2b3c09
    _rotr 12345678 7 f02468ac
    _rotl 12345678 32 12345678
    _rotr 12345678 32 12345678
    _rotl 12345678 33 2468acf0
    _rotr 12345678 33 91a2b3c
    _rotl 12345678 -1 91a2b3c
    _rotr 12345678 -1 2468acf0
    _rotl64 123456789abcdef0 0 123456789abcdef0
    _rotr64 123456789abcdef0 0 123456789abcdef0
    _rotl64 123456789abcdef0 7 1a2b3c4d5e6f7809
    _rotr64 123456789abcdef0 7 e02468acf13579bd
    _rotl64 123456789abcdef0 32 9abcdef012345678
    _rotr64 123456789abcdef0 32 9abcdef012345678
    _rotl64 123456789abcdef0 33 3579bde02468acf1
    _rotr64 123456789abcdef0 33 4d5e6f78091a2b3c
    _rotl64 123456789abcdef0 63 91a2b3c4d5e6f78
    _rotr64 123456789abcdef0 63 2468acf13579bde0
    _rotl64 123456789abcdef0 -33 4d5e6f78091a2b3c
    _rotr64 123456789abcdef0 -33 3579bde02468acf1
    _byteswap_ushort 5678 7856
    _byteswap_ulong 12345678 78563412
    _byteswap_uint64 12345678 7856341200000000
    _byteswap_ushort def0 f0de
    _byteswap_ulong 9abcdef0 f0debc9a
    _byteswap_uint64 123456789abcdef0 f0debc9a78563412
    _abs64 123456789abcdef0 123456789abcdef0
    _abs64 8000000000000000 8000000000000000
    _abs64 ffffffffffffffff 1
    _abs64 ffffffff00000000 100000000
`.trim().split('\n').map(line=>line.trim().split(' '));

const HALVES = { low64: (/** @type {bigint} */ x)=>Number(x & 0xffffffffn),
    high64: (/** @type {bigint} */ x)=>Number(x >> 32n),
    int64: (/** @type {number} */ low, /** @type {number} */ high)=>
        BigInt(high >>> 0) << 32n | BigInt(low >>> 0) };

test('numbers are turned, swapped and made positive as Microsoft\'s runtime does', ()=>{
    for (const [name, x, ...rest] of ANSWERS)
    {
        const wide = name.endsWith('64');
        const run = /** @type {any} */ (bits)[name];
        const by = rest.slice(0, -1).map(Number);
        const value = BigInt(`0x${x}`);
        const answer = wide ? run(HALVES, value, ...by) : run(Number(value), ...by);
        assert.equal(answer.toString(16), rest.at(-1), [name, x, ...rest].join(' '));
    }
});
