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

test('a large copy among many small ones is counted as it is, not by a sample', ()=>{
    const root = mkdtempSync(join(tmpdir(), 'copy-guard-test-'));
    try
    {
        const src = join(root, 'modules', 'core', 'src');
        mkdirSync(src, { recursive: true });
        writeFileSync(join(src, 'package.json'), '{ "type": "module" }');
        writeFileSync(join(src, 'reads.js'), [
            'const guest = new Uint8Array(1 << 20);',
            'globalThis[Symbol.for(\'bottlify.guest\')].mark(guest.buffer);',
            'export function small(){ return guest.slice(0, 4); }',
            'export function large(){ return guest.slice(); }',
        ].join('\n'));
        const script = join(root, 'run.mjs');
        // More than one sample's worth of places, so that one of them is a sample's.
        writeFileSync(script, 'import { small, large } from \'./modules/core/src/reads.js\';\n'
            + 'for (let i = 0; i < 5000; i++){ small(); }\n'
            + 'for (let i = 0; i < 300; i++){ large(); }\n');
        const out = join(root, 'out');
        mkdirSync(out);
        const run = spawnSync(process.execPath, ['--import', GUARD, script],
            { env: { ...process.env, BOTTLIFY_COPY_GUARD_OUT: out }, encoding: 'utf8' });
        assert.equal(run.status, 0, run.stderr);
        const large = gather(out).find(({ site })=>site.endsWith('reads.js large'));
        assert.deepEqual([large?.count, large?.bytes], [300, 300 * 2 ** 20]);
    }
    finally
    {
        rmSync(root, { recursive: true, force: true });
    }
});

test('a write into the program\'s memory is counted by who asked the engine for it', ()=>{
    // The engine's own hands (cork-host.js) were named for 4.7 GB that tests had poured in.
    const root = mkdtempSync(join(tmpdir(), 'copy-guard-test-'));
    try
    {
        const cpu = join(root, 'modules', 'core', 'src', 'layers', 'cpu', 'internal');
        mkdirSync(cpu, { recursive: true });
        writeFileSync(join(cpu, 'cork-host.js'), [
            'const guest = new Uint8Array(64);',
            'globalThis[Symbol.for(\'bottlify.guest\')].mark(guest.buffer);',
            'function copyIn(at, bytes){ guest.set(bytes, at); }',
            'function outsideEngine(at, bytes){ copyIn(at, bytes); }',
            'function copyPiece(at, bytes){ outsideEngine(at, bytes); }',
            'function framePieces(at, bytes){ copyPiece(at, bytes); }',
            'function writeBlock(at, bytes){ framePieces(at, bytes); }',
            'export const host = { writePhysical: function guarded(at, bytes){',
            '    writeBlock(at, bytes); } };',
        ].join('\n'));
        const src = join(root, 'modules', 'core', 'src');
        writeFileSync(join(src, 'package.json'), '{ "type": "module" }');
        writeFileSync(join(src, 'asks.js'), 'import { host } from'
            + ' \'./layers/cpu/internal/cork-host.js\';\n'
            + 'export function asks(){ host.writePhysical(0, Uint8Array.of(1, 2)); }\n');
        const script = join(src, 'fills.test.js');
        writeFileSync(script, 'import { host } from \'./layers/cpu/internal/cork-host.js\';\n'
            + 'import { asks } from \'./asks.js\';\n'
            + 'asks(); host.writePhysical(8, new Uint8Array(16));\n');
        const out = join(root, 'out');
        mkdirSync(out);
        const run = spawnSync(process.execPath, ['--import', GUARD, script],
            { env: { ...process.env, BOTTLIFY_COPY_GUARD_OUT: out }, encoding: 'utf8' });
        assert.equal(run.status, 0, run.stderr);
        assert.deepEqual(gather(out).map(({ site, bytes })=>[site, bytes]),
            [['core/asks.js asks', 2]], 'and what the test itself wrote is not counted');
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
