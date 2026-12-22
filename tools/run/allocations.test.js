/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

test('a program of several threads is measured on its executors too, each by its sites', ()=>{
    const [found] = JSON.parse(execFileSync(process.execPath, ['tools/run/allocations.mjs',
        '--program', 'threads', '--frames', '2,60', '--json'], { cwd: ROOT, encoding: 'utf8' }));
    assert.deepEqual(found.threads.map((/** @type {any} */ one)=>one.thread),
        ['engine', 'executors']);
    for (const { thread, sites } of found.threads)
    {
        assert.ok(sites.length > 0, `${thread} has sites`);
        assert.ok(sites.every((/** @type {any} */ one)=>typeof one.site === 'string'),
            `${thread}'s sites are named`);
    }
});
