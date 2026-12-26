/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program that fills its bottle reads a file of its bundle (`test/fixtures/src/full-read.c`):
 * the blocks' room in the run's cache is made of its own pages, which go to the disk while the
 * read waits. Nothing is lost, each byte lies where it was asked, and what the program wrote
 * beside the buffer and everywhere else meanwhile is as it wrote it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from './app.js';
import { writeBundle } from './bundle-node.js';
import { fromBytes } from './bundle-fetch.fixture.js';
import { fakeOpfs } from './layers/filesystem/internal/opfs.fixture.js';

const MiB = 1 << 20;
const RAM = 128 * MiB;
const QUOTA = 4096 * MiB;

/** The file as a bundle's bytes, in blocks of 256 KiB, as a game's: a run of pages each. */
async function bundled(){
    const root = await mkdtemp(join(tmpdir(), 'full-read-'));
    const out = await mkdtemp(join(tmpdir(), 'full-read-out-'));
    try
    {
        const words = new Uint32Array(32 * MiB / 4);
        for (let k = 0; k < words.length; k++)
        {
            words[k] = Math.imul(k * 4, 2654435761) + 1;
        }
        await writeFile(join(root, 'data.bin'), new Uint8Array(words.buffer));
        const output = join(out, 'bundle.btl');
        await writeBundle({ root, output, blockSize: 256 << 10, store: true });
        return new Uint8Array(await readFile(output));
    }
    finally
    {
        await rm(root, { recursive: true, force: true });
        await rm(out, { recursive: true, force: true });
    }
}

const bundle = bundled();
for (const name of ['full-read', 'full-read64'])
{
    for (const { cores, flatSpace, fill } of [{ cores: 1, flatSpace: false, fill: 118 },
        { cores: 1, flatSpace: true, fill: 140 }, { cores: 3, flatSpace: false, fill: 140 },
        { cores: 3, flatSpace: true, fill: 118 }])
    {
        test(`${name}: ${fill} MiB written in a bottle of 128, ${cores} executor(s), its memory`
            + ` ${flatSpace ? 'flat' : 'by the frame table'}: a file is read whole`,
        { timeout: 120_000 }, async t=>{
            const disk = fakeOpfs({ quota: QUOTA });
            Object.defineProperty(navigator, 'storage', { configurable: true,
                value: { estimate: async()=>({ quota: QUOTA, usage: disk.used() }) } });
            t.after(()=>Reflect.deleteProperty(navigator, 'storage'));
            const app = await createApp({
                executable: new Uint8Array(await readFile(new URL(`../test/fixtures/${name}.exe`,
                    import.meta.url))),
                imagePath: `C:\\App\\${name}.exe`,
                commandLine: `${name}.exe ${cores === 1 ? '!' : ''} ${fill}`,
                memorySize: RAM, cpu: { cores }, exitNotice: false,
                cork: { config: { flatSpace } },
                bundle: { fetch: fromBytes(await bundle), prefix: 'App', store: null,
                    prefetch: false },
                pageFile: { root: disk.root } });
            t.after(()=>app.dispose());
            /** @type {string[]} */
            const lost = [];
            app.on('loss', (/** @type {any} */ { api, detail })=>{
                // Of the file's reads; one is said for the thread ended in a read, its file closed.
                if (/^(ReadFile|bundle|filesystem)$/.test(api)
                    && !/That file handle is not open/.test(detail))
                {
                    lost.push(`${api}: ${detail}`);
                }
            });
            let said = '';
            app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>{
                said += text;
            });
            const code = await app.run({ timeoutMs: 100_000 });
            assert.deepEqual(lost, []);
            assert.deepEqual(said.trim().split(/\r?\n/), ['the bottle is filled',
                ...cores === 1 ? ['a thread ended in a read is ended'] : [],
                'the file is read', 'and read again', 'and touched through a view',
                'the bytes on both sides are the neighbour\'s', 'the rest is as it was written']
                .map(line=>`ok   ${line}`));
            assert.equal(code, 0);
        });
    }
}
