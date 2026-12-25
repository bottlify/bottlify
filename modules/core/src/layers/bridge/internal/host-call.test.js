/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callExportAt } from './host-call.js';

/**
 * What a call is handed, and what it answers of `answer`.
 *
 * @param {string} sig @param {any[]} values @param {any} answer @param {4 | 8} [width]
 */
const called = (sig, values, answer, width = 4)=>{
    /** @type {any[]} */
    let given = [];
    const result = callExportAt(width)({ sig, handler: args=>{
        given = args;
        return answer;
    } }, values);
    return { given, result };
};

test('each argument is what a program of the width would have handed', ()=>{
    const every = 'BOOL F(HWND a, LPVOID b, LPVOID c, int d, int e, WORD f, SIZE_T g, WPARAM h, '
        + 'LPARAM i, WPARAM j, LPARAM k, LONGLONG l, double m)';
    const values = [-1, 0x90000000 | 0, 0x140001000, -5, 0xffffffff, -1, -1, -1, -1,
        2n ** 64n - 1n, 2n ** 64n - 1n, 0xfffffffe, 2, 0x80000000, 3];
    // The dwords of what is wider lie side by side, each by its sign.
    const pairs = [-2, 2, 0x80000000 | 0, 3];
    assert.deepEqual(called(every, values, 0).given, [0xffffffff, 0x90000000, 0x40001000, -5, -1,
        0xffff, 0xffffffff, 0xffffffff, -1, 0xffffffff, -1, ...pairs]);
    assert.deepEqual(called(every, values, 0, 8).given, [0xffffffff, 0x90000000, 0x140001000, -5,
        -1, 0xffff, 0xffffffff, 2n ** 64n - 1n, -1, 2n ** 64n - 1n, -1, ...pairs]);
    assert.deepEqual(called('BOOL F(SIZE_T a)', [2 ** 32], 0).given, [0xffffffff],
        'a size past a dword is the largest there is, not none');
});

test('an export that declares nothing is given what the host holds', ()=>{
    /** @type {any[]} */
    let given = [];
    callExportAt(8)({ argBytes: 8, handler: args=>{
        given = args;
    } }, [0x140001000, -1]);
    assert.deepEqual(given, [0x140001000, -1]);
});

test('its answer is an address unsigned, whole past 4 GiB, and any other dword by its sign',
    async()=>{
        assert.equal(called('LPVOID F(void)', [], 0x90000000 | 0).result, 0x90000000);
        assert.equal(called('LPVOID F(void)', [], 0x140001000).result, 0x140001000);
        assert.equal(called('DWORD F(void)', [], -1).result, 0xffffffff);
        assert.equal(called('HRESULT F(void)', [], 0x80004005).result, 0x80004005 | 0);
        assert.equal(await called('LPVOID F(void)', [], Promise.resolve(-16)).result, 0xfffffff0);
        assert.equal(called('void F(void)', [], undefined).result, undefined);
    });
