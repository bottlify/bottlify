/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run `machine-memory.itest.js` gates the machine's memory with: a parent that starts
 * children four at a time, each asking its heap for a block. The gate runs it on a thread
 * of its own too, where a wait that never ends is a worker that never answers rather than
 * a test file that never ends.
 */

import assert from 'node:assert/strict';
import { openAccount } from '@bottlify/cellar';
import { createApp } from './app.js';
import { testAccount } from './layers/cpu/testing.fixture.js';
import { fakeOpfs } from './layers/filesystem/internal/opfs.fixture.js';

const MiB = 1 << 20;
export const MEMORY_SIZE = 512 * MiB;

/**
 * How the parent is run: the run's accounts made of `account` (`testAccount`'s sizes)
 * where given, a page file in a folder of its own where `pageFile`.
 *
 * @typedef {{ account?: { machineMemory?: number, tabMemory?: number },
 *     machineMemory?: number, cores?: number, concurrency?: 1 | 2, memorySize?: number,
 *     pageFile?: boolean }} ParentRun
 */

/**
 * Runs `images.parent`, its child `images.child` at C:\App\child.exe, and answers each
 * child's exit code, the divergences said, the cpu layer's figures, and the run's
 * accounts' figures as it left them.
 *
 * @param {ParentRun} how @param {{ parent: Uint8Array, child: Uint8Array }} images
 */
export async function runParent(how, images){
    const { account, machineMemory, cores = 1, concurrency = 1, memorySize = MEMORY_SIZE,
        pageFile = false } = how;
    const budget = account ? testAccount(account) : undefined;
    // Cellar takes a page file into account only with a measured disk quota.
    // The worker has no browser storage manager. Let it see the same space
    // the test volume will actually enforce.
    // The frames are promised half of it (`createMemory`), so twice the RAM.
    const quota = 4 * memorySize;
    const disk = pageFile ? fakeOpfs({ quota }) : null;
    const storage = Object.getOwnPropertyDescriptor(navigator, 'storage');
    if (disk)
    {
        Object.defineProperty(navigator, 'storage', { configurable: true, value: {
            estimate: async()=>({ quota, usage: disk.used() }),
        } });
    }
    const app = await createApp({
        executable: images.parent,
        imagePath: 'C:\\App\\parent.exe',
        memorySize,
        cpu: { cores },
        concurrency,
        ...budget ? { memoryBudget: budget } : {},
        ...machineMemory ? { machineMemory } : {},
        ...disk ? { pageFile: { root: disk.root } } : {},
        storage: { load: async()=>({ files: [{ path: 'C:\\App\\child.exe',
            bytes: images.child }] }) },
    }).finally(()=>{
        if (disk && storage)
        {
            Object.defineProperty(navigator, 'storage', storage);
        }
        else if (disk)
        {
            Reflect.deleteProperty(navigator, 'storage');
        }
    });
    /** @type {number[]} */
    const codes = [];
    /** @type {string[]} */
    const said = [];
    let cpu;
    try
    {
        app.on('process-resumed', (/** @type {any} */ event)=>codes.push(event.code >>> 0));
        app.on('divergence', (/** @type {any} */ event)=>said.push(`${event.api}: ${event.detail}`));
        assert.equal(await app.run({ timeoutMs: 300_000 }), 0, 'the parent ran to its end');
        cpu = app.diagnostics().find((/** @type {any} */ table)=>table.name === 'cpu')?.metrics;
    }
    finally
    {
        await app.dispose();
    }
    // The accounts as the run left them, every process gone.
    return { codes, said, cpu: JSON.parse(JSON.stringify(cpu ?? null)),
        machine: budget ? openAccount(budget.machine).figures() : null,
        tab: budget ? openAccount(budget.tab).figures() : null };
}
