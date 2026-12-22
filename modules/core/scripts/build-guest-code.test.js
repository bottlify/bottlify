/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The committed x86 is what its source compiles to: a source edited without
 * `npm run build:guest-code` would otherwise run one function as its handler
 * and another as its x86, and only the equivalence test's inputs would say so.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { binaryGuestCode, compileGuestCode } from './build-guest-code.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const compiled = compileGuestCode();

test('every @guestCode module\'s x86 is its source compiled now', async()=>{
    const modules = await compiled;
    assert.ok(modules.length > 0, 'the tree has @guestCode functions');
    for (const { target, text } of modules)
    {
        // Line endings are the checkout's (a Windows one writes CRLF), not the compiler's.
        const committed = (await readFile(target, 'utf8').catch(()=>'(missing)'))
            .replace(/\r\n/g, '\n');
        assert.equal(committed, text.replace(/\r\n/g, '\n'),
            `${relative(ROOT, target)} is stale: npm run build:guest-code`);
    }
});

test('parallel dist builds preserve every compiled byte and export in its own buffer', async()=>{
    // The two widths' tables: the modules declaring them have no bytes.
    const modules = (await compiled).filter(({ target })=>/\.x(64|86)\.js$/.test(target));
    const plugin = binaryGuestCode(modules);
    const imports = modules.map(({ target }, index)=>
        `export * as table${index} from './${relative(ROOT, target).replaceAll('\\', '/')}';`);
    /** @param {boolean} packed */
    const bundle = async packed=>{
        const result = await build({
            bundle: true, write: false, format: 'esm', platform: 'browser', minify: true,
            target: ['es2022'], plugins: packed ? [plugin] : [],
            stdin: { contents: imports.join('\n'), resolveDir: ROOT },
        });
        return result.outputFiles[0].contents;
    };
    const [plain, first, second] = await Promise.all([bundle(false), bundle(true), bundle(true)]);
    assert.deepEqual(first, second, 'concurrent builds are deterministic');
    assert.ok(first.length < plain.length, 'the binary tables shrink the shipped JavaScript');
    const encoded = Buffer.from(first).toString('base64');
    const loaded = await import(`data:text/javascript;base64,${encoded}`);
    const buffers = new Set();
    for (const [index, { target }] of modules.entries())
    {
        const original = await import(pathToFileURL(target).href);
        const table = loaded[`table${index}`];
        assert.deepEqual({ ...table }, { ...original }, relative(ROOT, target));
        for (const entry of Object.values(table.COMPILED))
        {
            assert.equal(entry.code.byteOffset, 0);
            assert.equal(entry.code.buffer.byteLength, entry.code.byteLength);
            assert.equal(buffers.has(entry.code.buffer), false);
            buffers.add(entry.code.buffer);
        }
    }
    assert.ok(buffers.size > 0);
});
