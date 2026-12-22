/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread loads only the code its program uses: a program is started in a
 * node of its own and every module that node loaded is looked at.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const RUNNER = fileURLToPath(new URL('./loaded-code.fixture.js', import.meta.url));

/** @param {string} exe @returns {Promise<{ code: number, output: string, loaded: string[] }>} */
async function run(exe){
    const { stdout } = await promisify(execFile)(process.execPath, [RUNNER,
        fileURLToPath(new URL(`../test/fixtures/${exe}`, import.meta.url))],
    { maxBuffer: 1 << 26 });
    return JSON.parse(stdout);
}

for (const [exe, own, other] of [['hello.exe', '.x86.js', '.x64.js'],
    ['hello64.exe', '.x64.js', '.x86.js']])
{
    test(`${exe} loads the guest code of its own width alone`, { timeout: 120000 }, async()=>{
        const { code, output, loaded } = await run(exe);
        assert.equal(code, 0);
        assert.match(output, /hello/i);
        assert.ok(loaded.some(url=>url.endsWith(`/inguest${own}`)), 'its own width is loaded');
        assert.deepEqual(loaded.filter(url=>url.endsWith(other)
            && !url.endsWith('/system/x86.js')), []);
    });
}
