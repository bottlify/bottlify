/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callExport } from './host-call.js';

/** What a call is handed, and what it answers of `answer`. */
const called = (/** @type {string} */ sig, /** @type {any[]} */ values, /** @type {any} */ answer)=>{
    /** @type {any[]} */
    let given = [];
    const result = callExport({ sig, handler: args=>{
        given = args;
        return answer;
    } }, values);
    return { given, result };
};

test('each argument is the value its type says, however the host holds it', ()=>{
    const { given } = called('BOOL F(HWND a, LPVOID b, LPVOID c, int d, WORD e, SIZE_T f, '
        + 'LONGLONG g, LPARAM h)',
    [-1, 0x90000000 | 0, 0x140001000, -5, -1, -1, 1, 2, 0x140002000], 0);
    assert.deepEqual(given,
        [0xffffffff, 0x90000000, 0x140001000, -5, 0xffff, 0xffffffff, 1, 2, 0x140002000]);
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
