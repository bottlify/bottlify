/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A run of test files goes on past a failing test and past a file whose
 * process dies, and ends saying each failure with its place and cause.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runTests } from './test-run.mjs';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

test('a failure is said with its place, a dead file is said, and the run reaches its end', ()=>{
    const dir = mkdtempSync(join(tmpdir(), 'test-run-'));
    try
    {
        const write = (/** @type {string} */ name, /** @type {string[]} */ lines)=>{
            const file = join(dir, name);
            writeFileSync(file, [`import { test } from 'node:test';`, ...lines].join('\n'));
            return file;
        };
        const files = [
            write('a.test.js', [`test('passes', ()=>{});`]),
            write('b.test.js', [`test('fails here', ()=>{ throw new Error('the reason'); });`]),
            write('c.test.js', [`test('kills its process', ()=>{ process.exit(9); });`]),
            write('d.test.js', [`test('still runs', ()=>{});`]),
        ];
        const statusFile = join(dir, 'status.txt');
        const state = runTests({ files, cwd: ROOT, statusFile, stage: 'sample',
            timeoutMs: 30_000 });
        assert.equal(state.done.length, 4, 'every file reached');
        assert.equal(state.pass, 2);
        assert.ok(state.failures.some(line=>/b\.test\.js:2 fails here - the reason/.test(line)),
            state.failures.join('\n'));
        assert.ok(state.failures.some(line=>/c\.test\.js/.test(line)), state.failures.join('\n'));
        assert.match(readFileSync(statusFile, 'utf8'), /4\/4 files/);
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
});
