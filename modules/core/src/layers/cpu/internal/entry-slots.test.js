/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { createCorkHost } from './cork-host.js';
import { testAccount } from '../testing.fixture.js';
import { entrySlotsOf } from './entry-slots.js';

const MIB = 1 << 20;

test('the entry hash is a share of the bottle, a power of two, whole from 1 GiB', ()=>{
    assert.deepEqual([64, 256, 384, 512, 1000, 1024, 4096].map(hot=>
        Math.log2(entrySlotsOf({ hot: hot * MIB }))), [18, 18, 18, 18, 18, 19, 19]);
});

test('an entry hash with no room left is said once, with how many slots it has', async()=>{
    /** @type {string[]} */
    const said = [];
    const host = createCorkHost(/** @type {any} */ ({ memoryBudget: testAccount(), engine,
        memorySize: 16 << 20, trapPort: 0x1234, entryVector: 0x7000, initialStack: 0x300000,
        onHashFull: (/** @type {string} */ detail)=>said.push(detail),
        cork: { hashSlots: 1 << 10, sliceMs: Infinity, worker: false } }));
    // inc eax; ret - as many functions apart as the hash has slots, all there before the first
    // is translated: a write into a page of code lets go of what was made of it.
    const at = Array.from({ length: 1024 }, (_, i)=>0x100000 + i * 16);
    at.forEach(address=>host.writePhysical(address, Uint8Array.of(0x40, 0xc3)));
    for (const [i, address] of at.entries())
    {
        host.cork().noteHot(address, 0);
        // A few at a time: the queue of what is hot is short.
        i % 4 === 3 && await host.cork().translatePending();
    }
    const { entriesAll } = host.corkDiagnostics();
    assert.ok(entriesAll > 768, `${entriesAll} entries`);
    assert.equal(said.length, 1);
    assert.match(said[0], /^the entry hash is full, 768 of 1024 slots: /);
});

test('a process of a small bottle takes 9 MiB less of it, and a size named in the config stands',
    async()=>{
        const taken = async(/** @type {number} */ hot, /** @type {any} */ cork = {})=>{
            const run = await createMemory({ memory: { hot: hot * MIB } });
            const before = run.pages.free();
            const host = createCorkHost(/** @type {any} */ ({ memoryBudget: testAccount(), engine,
                memorySize: 64 << 20, space: 2 ** 32, run, trapPort: 0x1234, entryVector: 0x7000,
                initialStack: 0x300000, cork: { sliceMs: Infinity, ...cork } }));
            const { hashSlots } = host.corkDiagnostics();
            return { hashSlots, pages: before - run.pages.free() };
        };
        const small = await taken(256);
        const whole = await taken(256, { hashSlots: 1 << 20 });
        assert.deepEqual([small.hashSlots, whole.hashSlots], [1 << 18, 1 << 20]);
        assert.equal(whole.pages - small.pages, 9 * MIB / 65536);
    });
