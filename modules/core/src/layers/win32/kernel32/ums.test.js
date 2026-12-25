/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createUmsFunctions } from './ums.js';

const ERROR_NOT_SUPPORTED = 50;
/** kernel32's user-mode scheduling exports, by the arguments each takes. */
const EXPORTS = {
    CreateUmsCompletionList: 1, CreateUmsThreadContext: 1, DeleteUmsCompletionList: 1,
    DeleteUmsThreadContext: 1, DequeueUmsCompletionListItems: 3, EnterUmsSchedulingMode: 1,
    ExecuteUmsThread: 1, GetCurrentUmsThread: 0, GetNextUmsListItem: 1,
    GetUmsCompletionListEvent: 2, QueryUmsThreadInformation: 5, SetUmsThreadInformation: 4,
    UmsThreadYield: 1,
};

test('a 64-bit process has every UMS function, and each refuses with ERROR_NOT_SUPPORTED', ()=>{
    /** @type {number[]} */
    const errors = [];
    /** @type {string[]} */
    const said = [];
    const table = createUmsFunctions({ pointerSize: 8, setLastError: code=>errors.push(code),
        divergence: api=>said.push(api) });
    assert.deepEqual(Object.keys(table).sort(), Object.keys(EXPORTS).sort());
    for (const [name, count] of Object.entries(EXPORTS))
    {
        errors.length = 0;
        said.length = 0;
        assert.equal(table[name].handler(new Array(count).fill(0x1000)), 0, name);
        assert.deepEqual(errors, [ERROR_NOT_SUPPORTED], name);
        assert.deepEqual(said, [name], 'a refusal Windows 7 would not make is said');
        const params = /\((.*)\)$/.exec(table[name].sig)?.[1] ?? '';
        assert.equal(params === 'void' ? 0 : params.split(',').length, count, table[name].sig);
    }
});

test('a 32-bit process has none of them, as a 32-bit kernel32 exports none', ()=>{
    assert.deepEqual(createUmsFunctions({ pointerSize: 4 }), {});
});
