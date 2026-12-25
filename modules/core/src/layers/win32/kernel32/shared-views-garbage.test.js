/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a turn's look at the shared views makes: a program with a section two views show has it
 * read at every turn's end, thousands of times a second.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { createMemory } from '@bottlify/cellar';
import { createCorkHost } from '../../cpu/internal/cork-host.js';
import { testAccount } from '../../cpu/testing.fixture.js';
import { settledBytes } from '../../graphics/opengl/allocation.fixture.js';
import { createSharedViews } from './shared-views.js';
import * as engine from '../../../../../cork/src/index.js';

// What the code makes before V8's last two compilers take part of it away.
setFlagsFromString('--no-turbofan');
setFlagsFromString('--no-maglev');

const [HERE, THERE, BYTES, TURNS] = [0x400000, 0x410000, 0x3000, 2000];

test('a turn that wrote nothing to a shared view makes no view of the memory', async()=>{
    const run = await createMemory({ memory: { hot: 16 << 20 } });
    const cpu = createCorkHost(/** @type {any} */ ({ memoryBudget: testAccount(), run, engine,
        memorySize: 16 << 20, cork: { sliceMs: Infinity, hashSlots: 1 << 12 } }));
    assert.equal(cpu.back(HERE, HERE + 0x20000), true);
    const shared = createSharedViews(run);
    const section = {};
    for (const address of [HERE, THERE])
    {
        shared.attach(section, BYTES, /** @type {any} */ ({ process: 1, address, offset: 0,
            length: BYTES, foldRuns: cpu.foldRuns, write: cpu.writePhysical, zero(){} }));
    }
    const turns = ()=>{
        for (let turn = 0; turn < TURNS; turn++)
        {
            shared.enter(1);
            shared.leave(1);
        }
    };
    turns();
    const bytes = await settledBytes(turns, TURNS) / TURNS;
    assert.ok(bytes <= 40, `${bytes.toFixed(1)} bytes a turn`);
});
