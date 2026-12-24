/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The four waits on one object in the guest (`sync-guest.js`) against the host's own, with
 * routines queued between (`waits.c`): seeded programs whose every answer, last error and
 * routine's place fold into the exit code; and two threads at once, one releasing jobs and
 * queueing routines, the other having each of them once.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';

/** The exit code, and how many waits crossed. @param {string} name @param {string} line @param {Record<string, any>} options */
async function run(name, line, options){
    const app = await createApp({ commandLine: `waits.exe ${line}`, exitNotice: false, ...options,
        executable: new Uint8Array(await readFile(
            new URL(`../test/fixtures/${name}.exe`, import.meta.url))) });
    try
    {
        const code = (await app.run({ timeoutMs: 60_000 })) >>> 0;
        const bridge = /** @type {any[]} */ (await app.debug.tables())
            .find(table=>table.name === 'bridge');
        const waits = bridge.metrics.byFunction.map((/** @type {string} */ row)=>row.split(' '))
            .filter((/** @type {string[]} */ [call])=>/!WaitFor/.test(call))
            .reduce((/** @type {number} */ sum, /** @type {string[]} */ row)=>
                sum + Number(row[1]), 0);
        return { code, waits };
    }
    finally
    {
        await app.dispose();
    }
}

const IN_HOST = { win32: { handleWords: false } };

for (const name of ['waits', 'waits64'])
{
    test(`seeded waits of every form answer alike in the guest and in the host: ${name}`,
        { timeout: 300_000 }, async()=>{
            const codes = new Set();
            for (const seed of ['1', '2', '3', '4'])
            {
                const host = await run(name, seed, IN_HOST);
                for (const cores of [1, 2])
                {
                    const guest = await run(name, seed, { cpu: { cores } });
                    assert.equal(guest.code, host.code, `seed ${seed}, executors ${cores}`);
                    assert.ok(guest.waits * 4 < host.waits,
                        `${guest.waits} waits crossed, ${host.waits} in the host`);
                }
                codes.add(host.code);
            }
            assert.equal(codes.size, 4, 'each seed its own answers');
        });

    test(`jobs released and routines queued as another thread waits are each had once: ${name}`,
        { timeout: 300_000 }, async()=>{
            for (const options of [{ cpu: { cores: 1 } }, { cpu: { cores: 2 } },
                { cpu: { cores: 2 }, win32: { waitLook: 200 } },
                { cpu: { cores: 2 }, ...IN_HOST }])
            {
                assert.equal((await run(name, 'race 5', options)).code, 1);
                assert.equal((await run(name, 'order', options)).code, 1, 'in their order');
            }
        });
}

test('a look before a sleep is set as the program runs, and there is none on one executor',
    async()=>{
        for (const cores of [1, 2])
        {
            const app = await createApp({ exitNotice: false, cpu: { cores }, commandLine: 'waits 1',
                win32: { waitLook: 50 }, executable: new Uint8Array(await readFile(
                    new URL('../test/fixtures/waits64.exe', import.meta.url))) });
            await app.run({ timeoutMs: 60_000 });
            const { us, ...looks } = await app.debug.waitLook() ?? {};
            assert.equal(us, cores === 1 ? undefined : 50);
            assert.deepEqual(Object.keys(looks),
                cores === 1 ? [] : ['had', 'missed', 'passed', 'gaveWay']);
            assert.equal((await app.debug.waitLook(5000))?.us, cores === 1 ? undefined : 1000,
                'no longer than the most');
            await app.dispose();
        }
    });
