/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * `tscLow()`, the time-stamp counter's low dword, and `tscMid()`, its bits 20 to 51: `rdtsc` in
 * the i386 and the x86-64, the case's own count in the JavaScript. The count is given to all
 * three, past 32 bits and across the low dword's wrap; the variables live
 * across it keep their registers, EDX among them.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compileModule } from './compile.mjs';
import { DATA, equivalence, random } from './equivalence.mjs';

const SAMPLE = `
/**
 * The counts since an anchor, at most a bound, with what was given kept across the read.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} row @param {u32} a @param {u32} b
 * @returns {u32}
 */
export function since({ u32, setU32, tscLow }, row, a, b){
    let sum = 0;
    for (let i = 0; i < 3; i++)
    {
        sum = (sum + Math.imul(a, i) + b) | 0;
    }
    const passed = (tscLow() - u32(row)) >>> 0;
    setU32(row + 4, (sum + a + b) | 0);
    return passed < b ? passed : b;
}

/**
 * One busy variable, which takes the first register given, EDX, live across the read.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} out @param {u32} a
 * @returns {u32}
 */
export function held({ setU32, tscLow }, out, a){
    let x = a;
    x = (x ^ 5) >>> 0;
    x = (x + 7) >>> 0;
    setU32(out, tscLow());
    return (x ^ 9) >>> 0;
}

/**
 * Whether a moment has come, in units of 2^20 counts.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} out @param {u32} moment
 * @returns {u32}
 */
export function come({ setU32, tscMid }, out, moment){
    const at = tscMid();
    setU32(out, at);
    return ((at - moment) | 0) >= 0 ? 1 : 0;
}
`;

test('tscLow() reads the counter given at both widths, and keeps the variables', async()=>{
    const compiled = (/** @type {32 | 64} */ bits)=>Object.fromEntries(compileModule(SAMPLE,
        { bits, file: 'sample.js', values: {} }).map(fn=>[fn.name, fn]));
    const sources = await import(`data:text/javascript,${encodeURIComponent(SAMPLE)}`);
    const { same } = equivalence(/** @type {any} */ (compiled(32)), sources, undefined,
        /** @type {any} */ (compiled(64)));
    const next = random(3);
    let wrapped = 0;
    for (let round = 0; round < 60; round++)
    {
        const anchor = [next(), 0xfffffff0][next() % 2];
        const passed = next() % 0x10000;
        wrapped += anchor + passed > 0xffffffff ? 1 : 0;
        const tsc = (next() % 1000) * 2 ** 32 + (anchor + passed) % 2 ** 32;
        const row = new Uint8Array(new Uint32Array([anchor, 0]).buffer);
        assert.equal(same('since', { stack: [DATA, next(), 0x20000], memory: [[DATA, row]], tsc })
            .eax, passed);
        same('held', { stack: [DATA, next()], memory: [], tsc });
        const mid = Math.floor(tsc / 2 ** 20);
        for (const by of [-1, 0, 1, 0x1000])
        {
            assert.equal(same('come', { stack: [DATA, (mid + by) >>> 0], memory: [], tsc }).eax,
                by > 0 ? 0 : 1);
        }
    }
    assert.ok(wrapped > 5, 'the low dword wrapped');
});
