/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A process's further executors are handed its interpreter compiled: none of them
 * loads the text of it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { threadsProgram } from '../../../tools/fixtures/threads-program.mjs';

test('an executor loads no build of the interpreter', { timeout: 120000 }, async()=>{
    const directory = await mkdtemp(join(tmpdir(), 'executor-code-'));
    try
    {
        const exe = join(directory, 'program.exe');
        await writeFile(exe, threadsProgram({ rounds: 400, threads: 3 }));
        // A file, not `-e`: a worker of that takes no `--import` over.
        const runner = join(directory, 'run.mjs');
        await writeFile(runner, `
            import { readFile } from 'node:fs/promises';
            const { createApp } = await import(${
    JSON.stringify(new URL('./app.js', import.meta.url).href)});
            const app = await createApp({ cpu: { cores: 3 },
                executable: new Uint8Array(await readFile(${JSON.stringify(exe)})) });
            process.stdout.write(String(await app.run({ timeoutMs: 60000 })));
            await app.dispose();
            process.exit(0);`);
        const { stdout } = await promisify(execFile)(process.execPath, ['--import',
            new URL('./loaded-threads.fixture.js', import.meta.url).href, runner],
        { env: { ...process.env, LOADED_AT: directory } });
        assert.equal(stdout, '0');
        const threads = await Promise.all((await readdir(directory))
            .filter(name=>/^\d+$/.test(name))
            .map(async name=>(await readFile(join(directory, name), 'utf8')).split('\n')));
        const executors = threads.filter(loaded=>
            loaded.some(url=>url.endsWith('/executor.worker.js')));
        assert.ok(executors.length > 0, 'the program ran on further executors');
        for (const loaded of executors)
        {
            assert.deepEqual(loaded.filter(url=>/\/interp-wasm[^/]*\.bytes\.js$/.test(url)), []);
        }
    }
    finally
    {
        await rm(directory, { recursive: true });
    }
});
