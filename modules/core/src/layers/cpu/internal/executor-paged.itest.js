/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An executor's worker opens its process's frames with a page file where the process has one, and
 * with none where it has not: one that named its own all the same had the run believe in a disk,
 * and each wait for room put frames out to it for seconds, pages lying free.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { testAccount, testAccountCalls, testPageFile } from '../testing.fixture.js';
import { createCorkHost, loadHostEngine } from './cork-host.js';
import { createRemoteExecutor } from './executor.js';

const ENGINE_URL = new URL('../../../../../cork/src/index.js', import.meta.url).href;
const MIB = 1 << 20;

for (const paged of [false, true])
{
    test(`a process with ${paged ? 'a' : 'no'} page file has its executor open its frames with ${
        paged ? 'one' : 'none'}`, { timeout: 60_000 }, async()=>{
        const run = await createMemory({ memory: { hot: 64 * MIB, limit: 128 * MIB },
            threads: 4 });
        const pageFile = paged ? testPageFile() : null;
        /** @type {any} */
        const config = { space: 2 ** 31, memorySize: 64 * MIB, trapPort: 0x1234,
            entryVector: 0x7000, initialStack: 0x300000, executors: 2,
            memoryBudget: testAccount(), cork: { sliceMs: Infinity } };
        await loadHostEngine({ ...config, engine, run });
        const host = createCorkHost({ ...config, engine, run, pageFile });
        const { filed } = /** @type {any} */ (run.pages);
        assert.equal(filed(), paged, 'the process alone');
        const executor = await createRemoteExecutor({ host, index: 1, engineUrl: ENGINE_URL, run,
            config, account: { ...testAccountCalls, pageFile }, storeFailed: assert.fail });
        try
        {
            assert.equal(filed(), paged, 'with its executor');
        }
        finally
        {
            await executor.close();
            run.close();
        }
    });
}
