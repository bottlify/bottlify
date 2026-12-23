/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { memoryModule } from './module.js';
import { cpuForMemory } from './cpu.fixture.js';
import { testLog } from '../log/testing.fixture.js';
import { settledBytes } from '../graphics/opengl/allocation.fixture.js';

// A fraction, or a length a getter answers past 2^31 (2^30 in a browser), is a number on the
// heap in the code a browser runs before its last two compilers.
setFlagsFromString('--no-turbofan');
setFlagsFromString('--no-maglev');

test('asking where words lie in a RAM of 2 GiB makes no number', async()=>{
    // Reserved, not held: no page of it is written.
    const ram = new Uint8Array(new SharedArrayBuffer(2 ** 31));
    const log = await testLog();
    const cpu = cpuForMemory({ ramView: ()=>ram,
        readPhysical: (/** @type {number} */ at, /** @type {number} */ length)=>
            ram.subarray(at, at + length) });
    const memory = await memoryModule.create({}, /** @type {any} */ ({
        requireApi: (/** @type {string} */ name)=>(name === 'log' ? log : cpu),
        provide: ()=>{},
    }));
    const CALLS = 10_000;
    const place = { words: new Int32Array(0), at: 0 };
    let sum = 0;
    const ask = ()=>{
        for (let k = 0; k < CALLS; k++)
        {
            sum = sum + (memory.placedWords(0x10000 + k * 128, 32, place) ? place.at : 0) & 0xffff;
        }
    };
    for (let k = 0; k < 20; k++)
    {
        ask();
    }
    const bytes = await settledBytes(ask, CALLS);
    assert.ok(place.words.length === 2 ** 29 && bytes <= CALLS * 2,
        `${(bytes / CALLS).toFixed(1)} bytes a call`);
});
