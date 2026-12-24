/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An image's file stays within reach of our own code while the image is mapped. A program fills
 * its memory and reads a file through under a library's frame, then faults: the walk to the
 * library's handler (64 bits) and a call handed a table of the library (both) read frames of it no
 * one has touched, on the thread whose event loop fetches the bundle, where a block let go of
 * cannot come back. With no disk, with one that takes next to
 * nothing and with one that takes it all, at both widths.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from './app.js';
import { writeBundle } from './bundle-node.js';
import { fromBytes } from './bundle-fetch.fixture.js';
import { placesLength } from './bundle-fetch.js';
import { fakeOpfs } from './layers/filesystem/internal/opfs.fixture.js';

const MiB = 1 << 20;
const RAM = 128 * MiB;

/** @param {string} name */
const fixture = name=>readFile(new URL(`../test/fixtures/${name}`, import.meta.url));

/** The program's directory as a bundle's bytes. @param {string} wide */
async function bundled(wide){
    const root = await mkdtemp(join(tmpdir(), 'crowded-'));
    const out = await mkdtemp(join(tmpdir(), 'crowded-out-'));
    try
    {
        await writeFile(join(root, 'guard.dll'), await fixture(`crowded_guard${wide}.dll`));
        await writeFile(join(root, 'data.bin'), Buffer.alloc(48 * MiB, 7));
        await writeFile(join(root, 'crowded.exe'), await fixture(`crowded${wide}.exe`));
        const output = join(out, 'bundle.btl');
        await writeBundle({ root, output, blockSize: 0x10000, store: true });
        return new Uint8Array(await readFile(output));
    }
    finally
    {
        await rm(root, { recursive: true, force: true });
        await rm(out, { recursive: true, force: true });
    }
}

/**
 * @param {string} wide @param {Uint8Array} bundle
 * @param {{ fill: number, quota: number | null }} how  `fill`: MiB the program takes;
 *     `quota`: what the disk takes, null for none
 */
async function run(wide, bundle, { fill, quota }){
    const disk = quota === null ? null : fakeOpfs({ quota });
    const plain = fromBytes(bundle);
    let fetched = 0;
    /** @type {typeof plain} */
    const fetch = (offset, places, watch)=>{
        fetched += placesLength(places);
        return plain(offset, places, watch);
    };
    const storage = Object.getOwnPropertyDescriptor(navigator, 'storage');
    if (disk)
    {
        Object.defineProperty(navigator, 'storage', { configurable: true, value: {
            estimate: async()=>({ quota, usage: disk.used() }) } });
    }
    try
    {
        const app = await createApp({
            executable: new Uint8Array(await fixture(`crowded${wide}.exe`)),
            imagePath: 'C:\\App\\crowded.exe', commandLine: `crowded.exe ${fill}`,
            memorySize: RAM, machineMemory: 2 * RAM, cpu: { cores: 1 }, exitNotice: false,
            bundle: { fetch, prefix: 'App', store: null, prefetch: false },
            ...disk ? { pageFile: { root: disk.root } } : {} });
        try
        {
            let said = '';
            app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>{
                said += text;
            });
            const code = await app.run({ timeoutMs: 60_000 });
            return { code, fetched, said: said.trim().split(/\r?\n/) };
        }
        finally
        {
            await app.dispose();
        }
    }
    finally
    {
        if (storage)
        {
            Object.defineProperty(navigator, 'storage', storage);
        }
        else
        {
            Reflect.deleteProperty(navigator, 'storage');
        }
    }
}

for (const [bits, wide] of /** @type {const} */ ([[32, ''], [64, '64']]))
{
    test(`a library whose file was read long ago is read by our own code in a bottle short of`
        + ` memory (${bits}-bit)`, { timeout: 180_000 }, async()=>{
        const bundle = await bundled(wide);
        for (const how of [{ fill: 70, quota: null }, { fill: 110, quota: 2 * MiB },
            { fill: 90, quota: 8 * MiB }, { fill: 110, quota: 32 * MiB },
            { fill: 110, quota: 1024 * MiB }])
        {
            const { code, said, fetched } = await run(wide, bundle, how);
            // With a disk of 2 MiB the bottle has nothing left: the program's own reading may be
            // refused, said as a loss, never what is read of the image.
            const read = how.quota === 2 * MiB && code === 1
                ? 'FAIL the file is read' : 'ok   the file is read';
            assert.deepEqual(said, ['ok   the library is there', read,
                'ok   the exception is handled', 'ok   a call reads the library\'s table'],
            `${JSON.stringify(how)}, code ${code}`);
            // Read ahead past what memory holds, blocks put one another out: 1.1 GB for these 48.
            assert.ok(fetched < 3 * bundle.length,
                `${JSON.stringify(how)}: ${fetched} bytes fetched of ${bundle.length}`);
        }
    });
}
