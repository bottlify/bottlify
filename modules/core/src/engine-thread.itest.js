/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Where a run's processes stand in workers (`concurrency` 2 and 4), its own thread runs no
 * program and loads none of what a process's machine is made of - with one process more
 * than run at once too, which its parent's worker has the code for.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';
import { waitingParent } from '../../../tools/fixtures/spawn-program.mjs';

const leaf = buildExe({ imports: { 'KERNEL32.dll': ['ExitProcess'] }, code: ({ iat })=>[
    0x6a, 7, 0xff, 0x15, ...[0, 8, 16, 24].map(at=>(iat('ExitProcess') >>> at) & 0xff)] });

/** The layers only a process's machine has, as their one import names them. */
const MACHINE = [...(await readFile(new URL('./layers/machine.js', import.meta.url), 'utf8'))
    .matchAll(/from '\.(\/[a-z0-9]+\/module\.js)'/g)].map(([, path])=>`/layers${path}`);

for (const concurrency of [2, 4])
{
    test(`one process more than ${concurrency} at once: each runs, and the run's own thread`
        + ' has none of their code', { timeout: 120000 }, async()=>{
        const directory = await mkdtemp(join(tmpdir(), 'engine-thread-'));
        try
        {
            // Each starts the next and waits for it: all of them stand at once.
            const names = Array.from({ length: concurrency + 1 }, (_, i)=>`p${i}.exe`);
            await Promise.all(names.map((name, i)=>writeFile(join(directory, name),
                i === concurrency ? leaf : waitingParent(`C:\\App\\${names[i + 1]}`))));
            const { stdout } = await promisify(execFile)(process.execPath, [
                fileURLToPath(new URL('./loaded-code.fixture.js', import.meta.url)),
                join(directory, names[0]), String(concurrency),
                ...names.slice(1).map(name=>join(directory, name))], { maxBuffer: 1 << 26 });
            const { code, loaded, started } = JSON.parse(stdout);
            assert.equal(code, 7, 'the last one\'s code, through every parent');
            assert.deepEqual(started, names.map((name, i)=>
                [`C:\\App\\${name}`, i < concurrency]),
            'the one past the count in no worker of its own');
            assert.ok(loaded.some((/** @type {string} */ url)=>
                url.endsWith('/process/system-host.js')), 'this thread\'s modules are seen');
            assert.equal(MACHINE.length, 10);
            assert.deepEqual(loaded.filter((/** @type {string} */ url)=>
                MACHINE.some(path=>url.endsWith(path))), []);
        }
        finally
        {
            await rm(directory, { recursive: true });
        }
    });
}
