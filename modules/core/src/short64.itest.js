/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A 64-bit process in a bottle short of memory (`test/fixtures/src/short64.c`): what the 32-bit
 * programs of `frames-put-out`, `frames-cramped`, `child-room` and `scattered-room` hold, over a
 * space of 64 bits, whose tables are many times as large and lie as one run.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';
import { fakeOpfs } from './layers/filesystem/internal/opfs.fixture.js';

const MiB = 1 << 20;
const PATH = 'C:\\short64.exe';
const bytes = new Uint8Array(await readFile(new URL('../test/fixtures/short64.exe',
    import.meta.url)));

/**
 * The program asked `what`: its code, the frames put out and brought back, and what was lost,
 * but for a translation the run's cache had no room to keep.
 *
 * @param {string} what
 * @param {{ ram: number, machine?: number, cores?: number, concurrency?: 1 | 2,
 *     pageFile?: boolean }} how  `ram`, `machine`: MiB
 */
async function run(what, { ram, machine, cores = 1, concurrency = 1, pageFile = true }){
    const disk = fakeOpfs();
    const storage = Object.getOwnPropertyDescriptor(navigator, 'storage');
    // The quota is what says how large the page file is; Node has no storage manager of its own.
    Object.defineProperty(navigator, 'storage', { configurable: true, value: {
        estimate: async()=>({ quota: 8 * ram * MiB, usage: disk.used() }) } });
    try
    {
        const app = await createApp({ executable: bytes, imagePath: PATH,
            commandLine: `${PATH} ${what}`, concurrency, memorySize: ram * MiB,
            ...machine ? { machineMemory: machine * MiB } : {}, cpu: { cores },
            pageFile: pageFile ? { root: disk.root } : false,
            storage: { load: async()=>({ files: [{ path: PATH, bytes }] }) } });
        try
        {
            /** @type {string[]} */
            const losses = [];
            for (const name of ['loss', 'divergence', 'error'])
            {
                app.on(name, (/** @type {any} */ event)=>{
                    const said = event.detail ?? event.error?.message ?? event.reason;
                    if (!/the translation store|translating hot code/.test(said))
                    {
                        losses.push(`${name}: ${said}`);
                    }
                });
            }
            const code = await app.run({ timeoutMs: 80_000 }) >>> 0;
            const { metrics } = (await app.debug.tables()).find((/** @type {any} */ table)=>
                table.name === 'cpu');
            const { evictions, pagesIn } = metrics.cork.frameBacking;
            return { code, losses, evictions, pagesIn };
        }
        finally
        {
            await app.dispose();
        }
    }
    finally
    {
        if (storage)
        {
            Object.defineProperty(navigator, 'storage', storage);
        }
        else
        {
            Reflect.deleteProperty(navigator, 'storage');
        }
    }
}

for (const { name, what, how, code } of [
    { name: 'has its heap back as it was written', what: 'w 16 7', code: 0,
        how: { ram: 128, machine: 256 } },
    { name: 'has two threads\' frames back as written, on executors', what: 't 44 3', code: 0,
        how: { ram: 128, machine: 256, cores: 3 } },
    { name: 'starts a child from a bottle nearly full, on its own thread', what: 'f 225', code: 7,
        how: { ram: 256, machine: 768 } },
    { name: 'starts a child from a bottle nearly full, in a worker', what: 'f 225', code: 7,
        how: { ram: 256, machine: 768, concurrency: /** @type {const} */ (2) } },
])
{
    test(`a 64-bit program ${name}`, { timeout: 100_000 }, async()=>{
        const { losses, evictions, pagesIn, code: ended } = await run(what, how);
        assert.equal(ended, code, losses.join('; '));
        assert.deepEqual(losses, []);
        assert.ok(evictions > 0 && pagesIn > 0, `${evictions} put out, ${pagesIn} brought back`);
    });
}

// As many blocks as the bottle holds beside the run's own pages, which are more with a worker.
for (const [concurrency, blocks] of /** @type {[1 | 2, number][]} */ ([[1, 440], [2, 420]]))
{
    test('a 64-bit program whose bottle is free only here and there, with no page file, starts a'
        + ` child ${concurrency === 1 ? 'on its own thread' : 'in a worker'}`, {
        timeout: 100_000 }, async()=>{
        const { code, losses } = await run(`s ${blocks}`, { ram: 512, concurrency,
            pageFile: false });
        assert.equal(code, 7, losses.join('; '));
        assert.deepEqual(losses, []);
    });
}

for (const cores of [1, 3])
{
    test(`a 64-bit program observes the same in a bottle short of memory, on ${cores} executor(s)`,
        { timeout: 200_000 }, async()=>{
            const whole = await run('m 7 7 6000', { ram: 512, machine: 1024, cores });
            const short = await run('m 7 7 6000', { ram: 128, machine: 256, cores });
            assert.equal(whole.evictions, 0, 'room for all of it');
            assert.ok(short.evictions > 0 && short.pagesIn > 0, 'and not');
            assert.deepEqual([whole.losses, short.losses], [[], []]);
            assert.ok(whole.code >= 2 ** 31, `${whole.code}: refused`);
            assert.equal(short.code, whole.code);
        });
}
