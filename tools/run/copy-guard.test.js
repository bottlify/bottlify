/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The copy guard end to end: a script laid out as core's source marks a buffer
 * as the program's, copies out of it and writes host bytes into it; the guard
 * counts each by the function that made it, and counts nothing made from bytes
 * that are not the program's.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gather } from './copy-guard.mjs';

const GUARD = pathToFileURL(fileURLToPath(new URL('../lib/copy-guard.mjs', import.meta.url))).href;

test('a copy out of the program\'s bytes and bytes poured in count by their function', ()=>{
    const root = mkdtempSync(join(tmpdir(), 'copy-guard-test-'));
    try
    {
        const source = join(root, 'modules', 'core', 'src');
        mkdirSync(source, { recursive: true });
        const script = join(source, 'sample.js');
        writeFileSync(script, [
            'const guest = new Uint8Array(64);',
            'globalThis[Symbol.for(\'bottlify.guest\')].mark(guest.buffer);',
            'const host = new Uint8Array(64);',
            'function copyOut(){ return guest.slice(0, 16); }',
            'function pourIn(){ guest.set(Uint8Array.of(1, 2, 3), 8); }',
            'function hostOnly(){ return host.slice(0, 16); }',
            'function inPlace(){ guest.copyWithin(0, 8, 16); return guest.subarray(0, 4); }',
            // Code that tells an array's kind by its constructor sees the same value as the global.
            'if (new Uint8Array(2).constructor !== Uint8Array) throw new Error(\'constructor\');',
            'if (guest.subarray(1).constructor !== Uint8Array) throw new Error(\'subarray\');',
            'copyOut(); pourIn(); hostOnly(); inPlace();',
        ].join('\n'));
        const out = join(root, 'out');
        mkdirSync(out);
        const run = spawnSync(process.execPath, ['--import', GUARD, script],
            { env: { ...process.env, BOTTLIFY_COPY_GUARD_OUT: out }, encoding: 'utf8' });
        assert.equal(run.status, 0, run.stderr);
        const sites = gather(out)
            .map(({ kind, site, count, bytes })=>({ kind, site, count, bytes }))
            .sort((a, b)=>a.kind.localeCompare(b.kind));
        assert.deepEqual(sites, [
            { kind: 'in: host bytes written into the guest', site: 'core/sample.js pourIn',
                count: 1, bytes: 3 },
            { kind: 'out: slice', site: 'core/sample.js copyOut', count: 1, bytes: 16 },
        ]);
    }
    finally
    {
        rmSync(root, { recursive: true, force: true });
    }
});

test('a test is run where it can translate on its main thread, as core\'s own scripts run it', ()=>{
    // Every test that did was failed by the guard and counted nothing.
    const root = mkdtempSync(join(tmpdir(), 'copy-guard-test-'));
    try
    {
        const workspace = new URL('../../modules/cork/src/emit/workspace.js', import.meta.url).href;
        const file = join(root, 'translates.test.js');
        writeFileSync(file, `import { test } from 'node:test';
            import assert from 'node:assert/strict';
            import { workspacePlaced } from '${workspace}';
            test('placed', ()=>assert.ok(workspacePlaced()));`);
        const report = join(root, 'report.txt');
        const run = spawnSync(process.execPath, [fileURLToPath(new URL('./copy-guard.mjs',
            import.meta.url)), '--out', report, file], { encoding: 'utf8' });
        assert.equal(run.status, 0, run.stderr);
        assert.match(readFileSync(report, 'utf8'), /^copy guard: 1 test files, 1 tests, 0 failed/);
    }
    finally
    {
        rmSync(root, { recursive: true, force: true });
    }
});
