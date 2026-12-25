/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run's first program runs on the engine's thread however many may run at once
 * (`concurrency`): with one process a run is the same at 1, 2 and 4, thread for thread and module
 * for module, and a worker comes with the second process, while there is room for one.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';
import { waitingParent } from '../../../tools/fixtures/spawn-program.mjs';

const leaf = buildExe({ imports: { 'KERNEL32.dll': ['ExitProcess'] }, code: ({ iat })=>[
    0x6a, 7, 0xff, 0x15, ...[0, 8, 16, 24].map(at=>(iat('ExitProcess') >>> at) & 0xff)] });

/**
 * Programs run at `concurrency`, each starting the next and waiting for it: all stand at once.
 * @param {number} processes @param {number} concurrency
 */
async function run(processes, concurrency){
    const directory = await mkdtemp(join(tmpdir(), 'engine-thread-'));
    try
    {
        const names = Array.from({ length: processes }, (_, i)=>`p${i}.exe`);
        await Promise.all(names.map((name, i)=>writeFile(join(directory, name),
            i === processes - 1 ? leaf : waitingParent(`C:\\App\\${names[i + 1]}`))));
        const { stdout } = await promisify(execFile)(process.execPath, [
            fileURLToPath(new URL('./loaded-code.fixture.js', import.meta.url)),
            join(directory, names[0]), String(concurrency),
            ...names.slice(1).map(name=>join(directory, name))], { maxBuffer: 1 << 26 });
        const { code, loaded, started, threads } = JSON.parse(stdout);
        assert.equal(code, 7, 'the last one\'s code, through every parent');
        return { loaded: [...new Set(loaded)].sort(), started, threads };
    }
    finally
    {
        await rm(directory, { recursive: true });
    }
}

test('one process is run alike at any concurrency: the same threads, the same modules',
    { timeout: 120000 }, async()=>{
        const alone = await run(1, 1);
        assert.ok(alone.loaded.length > 100, 'its modules are seen');
        const { threads } = await run(2, 2);
        assert.ok(threads > alone.threads, `threads are counted: ${threads} with a second process`);
        for (const concurrency of [2, 4])
        {
            assert.deepEqual(await run(1, concurrency), alone, `concurrency ${concurrency}`);
        }
    });

for (const concurrency of [2, 4])
{
    test(`one process more than ${concurrency} at once: the first here, a worker for each of the`
        + ' others while there is room, the last beside its parent', { timeout: 120000 }, async()=>{
        const { started } = await run(concurrency + 1, concurrency);
        assert.deepEqual(started, Array.from({ length: concurrency }, (_, i)=>
            [`C:\\App\\p${i + 1}.exe`, i < concurrency - 1]));
    });
}
