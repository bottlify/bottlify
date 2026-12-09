/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CHECK = fileURLToPath(new URL('./check-module-registries.mjs', import.meta.url));
const INSIDE = 'export function make(){\n    return new FinalizationRegistry(()=>{});\n}\n';

/** @param {Record<string, string>} files @returns {number} the check's exit code */
const run = files=>{
    const dir = mkdtempSync(join(tmpdir(), 'registries-'));
    try
    {
        mkdirSync(join(dir, 'a'));
        for (const [name, text] of Object.entries(files))
        {
            writeFileSync(join(dir, 'a', name), text);
        }
        return spawnSync(process.execPath, [CHECK, dir]).status ?? -1;
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
};

const enough = Object.fromEntries([1, 2, 3, 4].map(n=>[`inside${n}.js`, INSIDE]));

test('registries made inside functions pass', ()=>{
    assert.equal(run(enough), 0);
});

test('a registry at a module\'s top level fails', ()=>{
    assert.equal(run({ ...enough,
        'module.js': 'const HELD = new FinalizationRegistry(release=>release());\n' }), 1);
});

test('a tree with too few registries to have been read fails', ()=>{
    assert.equal(run({ 'other.js': 'export const x = 1;\n' }), 1);
});
