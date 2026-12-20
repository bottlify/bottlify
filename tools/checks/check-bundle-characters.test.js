/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkBundles } from './check-bundle-characters.mjs';

test('only JavaScript counts, including split chunks and nested workers', t=>{
    const dist = mkdtempSync(join(tmpdir(), 'bundles-'));
    t.after(()=>rmSync(dist, { recursive: true, force: true }));
    mkdirSync(join(dist, 'cork'));
    writeFileSync(join(dist, 'data.json'), '"\u0100"');
    assert.throws(()=>checkBundles(dist), /npm run build/);
    writeFileSync(join(dist, 'core.js'), String.raw`const word = /[ÿ-\ufffd]/;`);
    assert.equal(checkBundles(dist), 1);
    writeFileSync(join(dist, 'cork', 'worker.js'), 'const word = /\u0100/;');
    assert.throws(()=>checkBundles(dist), /worker\.js.*U\+0100/);
    writeFileSync(join(dist, 'chunk.js'), '// \u{1f600}');
    assert.throws(()=>checkBundles(dist), /chunk\.js.*U\+1F600/);
});

test('the shipped JavaScript fits in Latin-1', ()=>{
    const core = join(import.meta.dirname, '../../modules/core');
    execFileSync(process.execPath, ['scripts/build.mjs'], { cwd: core });
    checkBundles(join(core, 'dist'));
});
