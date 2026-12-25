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
        Math.log2(entrySlotsOf({ hot: hot * MIB }))), [18, 18, 18, 19, 19, 20, 20]);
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
