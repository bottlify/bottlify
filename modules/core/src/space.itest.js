/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A 32-bit process whose space is larger than its RAM (`AppOptions.cpu.space`,
 * `roadmap/mmu.md` step 7.5), through `createApp`: its memory is the RAM from the
 * start and never grows, laid out as a growing memory's 2 GiB, and each 64 KiB the
 * program is given takes a frame of the RAM. A growing memory holds the highest
 * address given instead: the first heap block at 0x0C000000 grows it to 256 MiB.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';

const MiB = 2 ** 20;

/**
 * @param {string} name @param {Record<string, unknown>} cpu
 * @returns {Promise<{ code: number, guest: any }>}
 */
async function run(name, cpu){
    const app = await createApp({ cpu,
        executable: new Uint8Array(await readFile(new URL(`../test/fixtures/${name}.exe`,
            import.meta.url))),
        commandLine: `"C:\\${name}.exe"`, memorySize: 512 * MiB });
    try
    {
        const code = await app.run({ timeoutMs: 60000 });
        const found = app.diagnostics().find((/** @type {any} */ layer)=>layer.name === 'cpu');
        return { code, guest: found?.metrics?.guestMemory };
    }
    finally
    {
        await app.dispose();
    }
}

for (const name of ['hello', 'threads', 'crtdata'])
{
    test(`${name}.exe in a space larger than its RAM holds its RAM from the start and is given`
        + ' frames, where a growing memory holds the highest address given', async()=>{
        const growing = await run(name, {});
        assert.equal(growing.code, 0);
        assert.equal(growing.guest.growing, true);
        assert.equal(growing.guest.held, 256 * MiB, 'grown past the heap\'s first block');
        const spaced = await run(name, { space: true });
        assert.equal(spaced.code, 0);
        assert.equal(spaced.guest.growing, false);
        assert.equal(spaced.guest.held, 512 * MiB, 'the RAM, made whole');
        assert.ok(spaced.guest.given > 0 && spaced.guest.given < 8 * MiB,
            `${spaced.guest.given} bytes of frames given`);
    });
}

// Every executor backs frames from the process's one account of the RAM (in its last
// frames, shared): two never give one frame.
test('threads.exe on three executors in a space larger than its RAM', async()=>{
    const { code, guest } = await run('threads', { space: true, cores: 3 });
    assert.equal(code, 0);
    assert.equal(guest.held, 512 * MiB);
});
