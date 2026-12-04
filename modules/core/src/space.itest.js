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
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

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
        const growing = await run(name, { space: false });
        assert.equal(growing.code, 0);
        assert.equal(growing.guest.growing, true);
        assert.equal(growing.guest.held, 256 * MiB, 'grown past the heap\'s first block');
        // A 32-bit process's default.
        const spaced = await run(name, {});
        assert.equal(spaced.code, 0);
        assert.equal(spaced.guest.growing, false);
        assert.equal(spaced.guest.held, 512 * MiB, 'the RAM, made whole');
        // Each region whole from when it is declared: a thread's stack and the engine's
        // code span among them, not only what was written.
        assert.ok(spaced.guest.given > 0 && spaced.guest.given < 16 * MiB,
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

// A region is the guest's from when it is declared (`memory.register`), all of it:
// a stack's frames are there before the program reaches them, not only the one the
// host wrote its top into.
test('a thread reaching 256 KiB down its stack in a space larger than its RAM', async()=>{
    const DEEP = [0x81, 0xec, 0, 0, 4, 0];
    const app = await createApp({ cpu: { space: true }, memorySize: 512 * MiB,
        imagePath: 'C:\\App\\deep.exe', executable: buildExe({
            imports: { 'KERNEL32.dll': ['ExitProcess'] },
            code: ({ iat })=>[...DEEP, 0x89, 0x04, 0x24, 0x81, 0xc4, 0, 0, 4, 0,
                0x6a, 0, 0xff, 0x15, iat('ExitProcess') & 255, iat('ExitProcess') >>> 8 & 255,
                iat('ExitProcess') >>> 16 & 255, iat('ExitProcess') >>> 24],
        }) });
    try
    {
        assert.equal(await app.run({ timeoutMs: 60000 }), 0);
    }
    finally
    {
        await app.dispose();
    }
});
