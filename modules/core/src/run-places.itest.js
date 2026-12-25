/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Whose each page of the bottle is, as a program that draws, plays and runs its threads on
 * several executors leaves it: a page placed under no name is memory no report can explain.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';

for (const [name, cores] of /** @type {[string, number][]} */ ([['threads', 3], ['triangle', 1],
    ['ddraw', 1]]))
{
    test(`every page placed in the run of ${name}.exe says whose it is`, async()=>{
        const app = await createApp({ cpu: { cores }, memorySize: 512 << 20,
            executable: new Uint8Array(await readFile(new URL(`../test/fixtures/${name}.exe`,
                import.meta.url))), commandLine: `"C:\\${name}.exe"` });
        try
        {
            assert.ok(app.audio.open());
            assert.equal(await app.run({ timeoutMs: 60_000 }), 0);
            const { ranges } = app.runPlaces();
            const placed = ranges.filter((/** @type {any} */ { by })=>by === 'placed');
            assert.ok(placed.length > 5, `${placed.length} ranges placed`);
            assert.deepEqual(placed.filter((/** @type {any} */ range)=>!range.name), []);
        }
        finally
        {
            await app.dispose();
        }
    });
}
