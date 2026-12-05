/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A 32-bit process whose space is larger than its RAM (`AppOptions.cpu.space`,
 * `roadmap/mmu.md` step 7.5), through `createApp`: its 2 GiB space laid out as a
 * growing memory's, each 64 KiB the program is given a frame of the RAM, the lowest
 * free, and the memory as long as the frames given and the process's tables - never
 * the RAM it may reach. A growing memory holds the highest address given instead:
 * the first heap block at 0x0C000000 grows it to 256 MiB.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';
import { bigLibrary } from '../../../tools/fixtures/big-library.mjs';

const MiB = 2 ** 20;
/** @param {number} value */
const u32 = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];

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
    test(`${name}.exe in a space larger than its RAM holds the frames it is given, where a`
        + ' growing memory holds the highest address given', async()=>{
        const growing = await run(name, { space: false });
        assert.equal(growing.code, 0);
        assert.equal(growing.guest.growing, true);
        assert.equal(growing.guest.held, 256 * MiB, 'grown past the heap\'s first block');
        // A 32-bit process's default.
        const spaced = await run(name, {});
        assert.equal(spaced.code, 0);
        assert.equal(spaced.guest.growing, false);
        // The frames given, the process's tables and the run's cache (all pages of the
        // one memory), not the RAM's 512 MiB.
        assert.ok(spaced.guest.held >= spaced.guest.given && spaced.guest.held < 128 * MiB,
            `the frames given, the tables and the cache, not the RAM: ${spaced.guest.held}`);
        // Each region whole from when it is declared: a thread's stack and the engine's
        // code span among them, not only what was written.
        assert.ok(spaced.guest.given > 0 && spaced.guest.given < 16 * MiB,
            `${spaced.guest.given} bytes of frames given`);
    });
}

// Every executor backs frames from the memory's one account of the RAM (Cellar's, in its
// first page, shared): two never give one frame, and the memory grows with them all.
test('threads.exe on three executors in a space larger than its RAM', async()=>{
    const { code, guest } = await run('threads', { space: true, cores: 3 });
    assert.equal(code, 0);
    assert.ok(guest.held < 512 * MiB, `the frames given and the tables: ${guest.held}`);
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

/**
 * A program that loads a library of 24 MiB, frees it where `free` says, and exits 0;
 * 1 where it did not load.
 *
 * @param {boolean} free
 */
const loadsBig = free=>buildExe({
    imports: { 'KERNEL32.dll': ['LoadLibraryA', 'FreeLibrary', 'ExitProcess'] },
    data: { name: [...'big.dll'].map(character=>character.charCodeAt(0)).concat(0) },
    code: ({ iat, at })=>[
        0x68, ...u32(at('name')), 0xff, 0x15, ...u32(iat('LoadLibraryA')),
        0x85, 0xc0, 0x74, free ? 15 : 8,
        ...free ? [0x50, 0xff, 0x15, ...u32(iat('FreeLibrary'))] : [],
        0x6a, 0, 0xff, 0x15, ...u32(iat('ExitProcess')),
        0x6a, 1, 0xff, 0x15, ...u32(iat('ExitProcess')),
    ],
});

// A library unloaded gives its frames back (`memory.release`, `roadmap/mmu.md` B2): a
// program that frees one it loaded holds what one that never loaded it does.
test('a library unloaded gives the RAM under it back', async()=>{
    /** @param {boolean} free */
    const given = async free=>{
        const app = await createApp({ memorySize: 512 * MiB, imagePath: 'C:\\App\\load.exe',
            executable: loadsBig(free), storage: { load: async()=>({ files: [
                { path: 'C:\\App\\big.dll', bytes: bigLibrary(24) }] }) } });
        try
        {
            assert.equal(await app.run({ timeoutMs: 60000 }), 0);
            const cpu = app.diagnostics().find((/** @type {any} */ layer)=>layer.name === 'cpu');
            return cpu.metrics.guestMemory.given;
        }
        finally
        {
            await app.dispose();
        }
    };
    const kept = await given(false);
    const freed = await given(true);
    assert.ok(kept - freed >= 24 * MiB, `${kept} given with the library kept, ${freed} freed`);
});
