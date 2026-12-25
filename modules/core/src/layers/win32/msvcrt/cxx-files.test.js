/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMsvcp120Functions } from './msvcp120.js';
import { fakeMemory } from './harness.test.js';

test('random_device reads the number rand_s gave, gives the block back, and touches none'
    + ' where there is no memory', ()=>{
    const memory = fakeMemory();
    /** @type {string[]} */
    const calls = [];
    let room = memory.allocate(4);
    const answering = (/** @type {string} */ name, /** @type {Function} */ handler)=>({ handler:
        (/** @type {number[]} */ args)=>(calls.push(`${name} ${args}`), handler(args)) });
    const crt = new Proxy({ calloc: answering('calloc', ()=>room), free: answering('free', ()=>0),
        rand_s: answering('rand_s', (/** @type {number[]} */ [at])=>memory.setU32(at, 0x1234)) },
    { get: (/** @type {any} */ table, name)=>table[name] ?? { handler: ()=>0 } });
    const entry = createMsvcp120Functions(crt, /** @type {any} */ ({ guest: memory.guest,
        kernel32: ()=>({}), kernel32Address: ()=>0, addressOf: ()=>0 }))[
        '?_Random_device@std@@YAIXZ'];
    assert.equal(entry.handler([]), 0x1234);
    assert.deepEqual(calls, ['calloc 1,4', `rand_s ${room}`, `free ${room}`]);
    calls.length = 0;
    room = 0;
    assert.equal(entry.handler([]), 0);
    assert.deepEqual(calls, ['calloc 1,4']);
});
