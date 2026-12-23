/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { createMemory } from '@bottlify/cellar';
import { createCorkHost } from './cork-host.js';
import * as engine from '../../../../../cork/src/index.js';
import { testAccount } from '../testing.fixture.js';
import { settledBytes } from '../../graphics/opengl/allocation.fixture.js';

// A place or a length past 2^31 (2^30 in a browser) is a number on the heap in the code a
// browser runs before its last two compilers.
setFlagsFromString('--no-turbofan');
setFlagsFromString('--no-maglev');

const CALLS = 10_000;
/** @type {number[]} */
const written = [0, 0, 0, 0];

/** A host whose space lies in one run past a RAM of 2 GiB, one frame of it given. */
async function hostPastRam(){
    const run = await createMemory({ memory: { hot: 2 ** 31, window: 2 ** 31 } });
    const h = createCorkHost(/** @type {any} */ ({ memoryBudget: testAccount(), run, engine,
        space: 2 ** 31, memorySize: 2 ** 31,
        cork: { sliceMs: Infinity, hashSlots: 1 << 16, flatSpace: true } }));
    assert.equal(h.back(0x400000, 0x420000), true);
    return { h, run };
}

/** Bytes a call of `one` leaves, once its code is settled. @param {(k: number) => void} one */
async function perCall(one){
    const work = ()=>{
        for (let k = 0; k < CALLS; k++)
        {
            one(k);
        }
    };
    for (let k = 0; k < 20; k++)
    {
        work();
    }
    return await settledBytes(work, CALLS) / CALLS;
}

test('a copy out of a space past 2 GiB of the memory makes no number', async()=>{
    const { h, run } = await hostPastRam();
    const memory = run.memory.buffer;
    h.writePhysical(0x400000, Uint8Array.from({ length: 256 }, (_, i)=>i));
    const beside = new Uint8Array(memory, h.ramView().byteOffset + 0x410000, 0x1000);
    const apart = new Uint8Array(0x1000);
    for (const [name, into] of Object.entries({ beside, apart }))
    {
        const bytes = await perCall(k=>h.readInto(0x400000 + (k & 7) * 4, 64, into, (k & 15) * 4));
        assert.ok(bytes <= 2, `${name}: ${bytes.toFixed(1)} bytes a call`);
        // In words and not: the same bytes either way.
        for (const [from, length, at] of [[8, 64, 16], [5, 64, 16], [8, 63, 16], [8, 64, 17]])
        {
            into.fill(0xee);
            h.readInto(0x400000 + from, length, into, at);
            assert.deepEqual([...into.subarray(at - 1, at + length + 1)],
                [0xee, ...Array.from({ length }, (_, i)=>from + i), 0xee],
                `${from} ${length} ${at}`);
        }
    }
});

for (const [name, one] of /** @type {[string, (h: any) => (k: number) => void][]} */ ([
    ['asking which pages were written', h=>k=>h.takeWrites(0x400010 + (k & 7) * 4, 0x1234,
        written)],
    ['marking pages written', h=>()=>h.markWritten(0x400010, 64)],
    ['reading a dword', h=>k=>h.readU32(0x400010 + (k & 7) * 4)],
    ['asking where an address lies', h=>k=>h.placed(0x400010 + k)],
]))
{
    test(`${name} in a space past 2 GiB of the memory makes no number`, async()=>{
        const bytes = await perCall(one((await hostPastRam()).h));
        assert.ok(bytes <= 2, `${bytes.toFixed(1)} bytes a call`);
    });
}
