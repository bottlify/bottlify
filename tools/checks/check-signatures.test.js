/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * check-signatures.mjs's reading of a library's exports and how the counts are held to the
 * baseline. The sweep over the layers is the check itself (`npm run check:boundaries`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compare, exportsOf, routineCuts, untypedOf } from './check-signatures.mjs';

const handler = ()=>0;

test('an export without a signature is counted in each library that has it, data in none', ()=>{
    assert.deepEqual(exportsOf({
        'one.dll': { Named: { argBytes: 4, handler }, Signed: { sig: 'BOOL Signed(void)', handler },
            table: { data: new Uint8Array(4) } },
        'two.dll': { Named: { argBytes: 4, handler }, Signed: { argBytes: 0, handler } },
        'none.dll': undefined,
    }), { unsigned: { 'one.dll': ['Named'], 'two.dll': ['Named', 'Signed'] }, untyped: {} });
});

test('a type of no kind is told as it is written, a result\'s among them', ()=>{
    assert.deepEqual(untypedOf('BOOL Known(HWND hwnd, const RECT *rect)'), []);
    assert.deepEqual(untypedOf('Answered Made(Mystery one, DWORD two)'),
        ['Answered', 'Mystery one']);
});

test('a count that rose fails, and one that fell until it is written down', ()=>{
    const baseline = { unsigned: { a: 2, b: 1 }, patches: { '>>> 0': 3 } };
    /** @param {Record<string, number>} unsigned @param {number} sites */
    const told = (unsigned, sites)=>compare({ unsigned, patches: { '>>> 0': sites } }, baseline)
        .length;
    assert.equal(told({ a: 2, b: 1 }, 3), 0);
    assert.equal(told({ a: 3, b: 1 }, 3), 1);
    assert.equal(told({ a: 2, b: 1, c: 1 }, 3), 1);
    assert.equal(told({ a: 2 }, 2), 2);
});

test('a routine of the program\'s called at its low dword is found, however it is called', ()=>{
    const calls = (/** @type {string} */ text)=>routineCuts(text).map(({ call })=>call);
    assert.deepEqual(calls('await call(proc >>> 0, [data], thread)'), ['call(proc >>> 0']);
    assert.deepEqual(calls('host.call(\n    job.entry | 0,\n    [])'), ['call( job.entry | 0']);
    assert.deepEqual(calls('h.callGuest({ args, entry: to >>> 0 })'),
        ['callGuest({ args, entry: to >>> 0']);
    assert.deepEqual(calls('call(wholeAddress(proc), [point.x >>> 0])'), []);
    assert.deepEqual(routineCuts('one();\ncall(p >>> 0)').map(({ line })=>line), [2]);
});
