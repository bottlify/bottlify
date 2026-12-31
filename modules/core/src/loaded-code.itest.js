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
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const RUNNER = fileURLToPath(new URL('./loaded-code.fixture.js', import.meta.url));

/** @param {string} exe @returns {Promise<{ code: number, output: string, loaded: string[] }>} */
async function run(exe){
    const { stdout } = await promisify(execFile)(process.execPath, [RUNNER,
        fileURLToPath(new URL(`../test/fixtures/${exe}`, import.meta.url))],
    { maxBuffer: 1 << 26 });
    return JSON.parse(stdout);
}

/** The modules a library's code names (`library-code.js`), by their URL's end. */
const LIBRARY_MODULES = [...readFileSync(new URL('./layers/win32/library-code.js', import.meta.url),
    'utf8').matchAll(/import\('\.(\/[^']+)'\)(?!\.)/g)].map(([, path])=>`/layers/win32${path}`)
    // The COM registry is every process's, and the sockets' numbers and names too.
    .filter(path=>!/ole32\/objects|wsock32\/constants/.test(path));

for (const [exe, own, other] of [['hello.exe', '.x86.js', '.x64.js'],
    ['hello64.exe', '.x64.js', '.x86.js']])
{
    test(`${exe} loads its own width of guest code, one build of the interpreter, and no `
        + 'library it does not use',
    { timeout: 120000 }, async()=>{
        const { code, output, loaded } = await run(exe);
        assert.equal(code, 0);
        assert.match(output, /hello/i);
        assert.ok(loaded.some(url=>url.endsWith(`/inguest${own}`)), 'its own width is loaded');
        assert.deepEqual(loaded.filter(url=>url.endsWith(other)
                && !url.endsWith('/system/x86.js')), []);
        const builds = loaded.map(url=>/\/(interp-(?:run|wasm)[^/]*\.bytes\.js)$/.exec(url)?.[1])
            .filter(name=>name !== undefined);
        assert.deepEqual(builds, [`interp-run${exe === 'hello64.exe' ? '64' : ''}.bytes.js`]);
        assert.ok(LIBRARY_MODULES.length > 70, `${LIBRARY_MODULES.length} modules named`);
        assert.deepEqual(loaded.filter(url=>LIBRARY_MODULES.some(path=>url.endsWith(path))),
            []);
        // The common controls' classes are known to every process, by name alone.
        assert.deepEqual(loaded.filter(url=>/\/comctl32\/(?!classes\.js)/.test(url)), []);
    });
}
