/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { PLAIN_FILE, roomInRust } from './room-in-rust.mjs';

const ENTRY = `import { createMemory, createSpansMemory } from '@bottlify/cellar';
export { createMemory, createSpansMemory };`;

test('a bundle has the crate alone: a run places room by it, a buffer is refused by name',
    async()=>{
        const made = await build({ stdin: { contents: ENTRY,
            resolveDir: fileURLToPath(new URL('.', import.meta.url)) }, bundle: true,
        format: 'esm', platform: 'browser', external: ['node:*'], write: false, metafile: true,
        plugins: [roomInRust()] });
        const plain = Object.entries(Object.values(made.metafile.outputs)[0].inputs)
            .filter(([path])=>PLAIN_FILE.test(path));
        assert.equal(plain.length, 2, 'Cellar has those modules still, under those names');
        assert.ok(plain.every(([, { bytesInOutput }])=>bytesInOutput < 500), 'their names alone');
        const directory = await mkdtemp(join(tmpdir(), 'room-in-rust-'));
        try
        {
            const file = join(directory, 'cellar.mjs');
            await writeFile(file, made.outputFiles[0].contents);
            const { createMemory, createSpansMemory } = await import(pathToFileURL(file).href);
            const run = await createMemory({ memory: { hot: 32 << 20 } });
            assert.ok(run.place(100_000) > 0);
            assert.ok(run.spans(1 << 16).place(600) > 0);
            assert.throws(()=>createSpansMemory({ bytes: 1 << 16 }), /its crate does not reach/);
        }
        finally
        {
            await rm(directory, { recursive: true, force: true });
        }
    });
