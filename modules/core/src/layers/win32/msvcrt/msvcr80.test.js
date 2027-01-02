/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMsvcrtFunctions } from './functions.js';
import { createMsvcr80Functions } from './msvcr80.js';
import { createMsvcr120Functions } from './msvcr120.js';
import { fakeMemory } from './harness.test.js';

const runtimes = ()=>{
    const memory = fakeMemory();
    // The heap and the classes are placed by the process; a block and a name stand for them.
    const named = memory.allocate(8);
    const crt = { ...createMsvcrtFunctions(/** @type {any} */ ({ ...memory, write: ()=>{},
        callGuest: async()=>0 })),
    malloc: { handler: (/** @type {number[]} */ [size])=>memory.allocate(size) },
    calloc: { handler: (/** @type {number[]} */ [count, size])=>memory.allocate(count * size) },
    '?name@type_info@@QBEPBDXZ': { convention: 'thiscall', handler: ()=>named } };
    const table = (/** @type {any} */ made)=>/** @type {Record<string, any>} */ (made);
    return { memory, named,
        msvcr90: table(createMsvcr80Functions(crt, { guest: memory.guest,
            library: 'MSVCR90.dll' })),
        msvcr120: table(createMsvcr120Functions(crt, /** @type {any} */ (
            { guest: memory.guest, kernel32: ()=>({}) }))) };
};

test('the runtimes over msvcrt have its messages, as variables and by call', ()=>{
    const { memory, msvcr90 } = runtimes();
    assert.equal(msvcr90._sys_errlist.pointers.length, 43);
    assert.ok(msvcr90._sys_nerr.data());
    assert.equal(memory.u32(msvcr90.__sys_nerr.handler([])), 43);
});

test('type_info\'s _name_internal_method is name(), the node it is handed unused', ()=>{
    const { named, msvcr90 } = runtimes();
    const method = msvcr90['?_name_internal_method@type_info@@QBEPBDPAU__type_info_node@@@Z'];
    assert.equal(method.argBytes, 8, 'the object and the node');
    assert.equal(method.convention, 'thiscall');
    assert.equal(method.handler([0x2000, 0x1000]), named);
});

test('___lc_locale_name_func names no category in the C locale', ()=>{
    const { memory, msvcr120 } = runtimes();
    const names = msvcr120.___lc_locale_name_func.handler([]);
    assert.notEqual(names, 0);
    assert.deepEqual([0, 1, 2, 3, 4, 5].map(i=>memory.u32(names + i * 4)), [0, 0, 0, 0, 0, 0]);
    assert.equal(msvcr120.___lc_locale_name_func.handler([]), names);
});
