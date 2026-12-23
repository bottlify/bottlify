/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { TARGET, compilerFiles, versionModule } from './build-compiler-version.mjs';

const files = await compilerFiles();

test('the shader compiler\'s version is its files\': `npm run build` writes it', async()=>{
    assert.equal(await readFile(TARGET, 'utf8'), await versionModule(files),
        'stale: node scripts/build-compiler-version.mjs');
});

test('the version covers the whole compiler, and changes with any file of it', async()=>{
    for (const part of ['preprocess', 'hlsl-parser', 'hlsl-check', 'hlsl-lower', 'hlsl-backend',
        'hlsl-backend-legacy', 'hlsl-encode', 'hlsl-ctab', 'compile-cache'])
    {
        assert.ok(files.includes(`src/layers/win32/d3dx9/${part}.js`), part);
    }
    const versions = new Set([await versionModule(files, async()=>'')]);
    for (const changed of files)
    {
        versions.add(await versionModule(files, async file=>(file === changed ? 'x' : '')));
    }
    assert.equal(versions.size, files.length + 1);
    assert.equal(await versionModule(['a'], async()=>'1\r\n2'),
        await versionModule(['a'], async()=>'1\n2'), 'however a checkout ends its lines');
});
