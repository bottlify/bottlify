/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { forwarders } from './forwarders.js';

/** A context that tells what each of its methods was given. */
const told = ()=>{
    /** @type {any[][]} */
    const calls = [];
    return { calls, context: new Proxy({}, { get: (_, name)=>(/** @type {any[]} */ ...args)=>{
        calls.push([name, ...args]);
        return name === 'glIsShader' ? 1 : undefined;
    } }) };
};

test('a forwarder hands each argument on by its kind, whatever their count', ()=>{
    const { calls, context } = told();
    const table = forwarders(()=>context, { '': 'glFinish', uifa: 'glFour',
        uiuaiiu: 'glSeven', iiiiiiiiuu: 'glTen' });
    const far = 0x140000010;
    table.glFinish([]);
    table.glFour([-1, 0xffffffff, 0x3f000000, far]);
    table.glSeven([-1, -2, -3, -4, 5, 0xfffffffa, -7]);
    table.glTen([1, 2, 3, 4, 5, 6, 7, 0xfffffff8, -9, 10]);
    assert.deepEqual(calls, [['glFinish'], ['glFour', 0xffffffff, -1, 0.5, far],
        ['glSeven', 0xffffffff, -2, 0xfffffffd, 0xfffffffc, 5, -6, 0xfffffff9],
        ['glTen', 1, 2, 3, 4, 5, 6, 7, -8, 0xfffffff7, 10]]);
});

test('a forwarder answers a number, and zero for nothing or with no context current', ()=>{
    const { calls, context } = told();
    const table = { u: 'glIsShader glUseProgram' };
    const made = forwarders(()=>context, table);
    assert.deepEqual([made.glIsShader([3]), made.glUseProgram([3])], [1, 0]);
    assert.equal(forwarders(()=>null, table).glIsShader([3]), 0);
    assert.equal(calls.length, 2);
    assert.throws(()=>forwarders(()=>context, { ux: 'glNoSuch' }), /no such kinds/);
});
