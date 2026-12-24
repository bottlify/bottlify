/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program that lets go of 640 MB of textures in a bottle of 256, no frame shown, its graphics
 * worker behind (`test/fixtures/src/full-heap.c`): blocks waiting for their reads are neither
 * counted as full, nor so many that a new one finds no page at its first store.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInGraphicsThread } from './host/graphics-thread.fixture.js';

for (const name of ['full-heap', 'full-heap64'])
{
    for (const run of [1, 2, 3])
    {
        test(`${name}: every texture is given, run ${run}`, { timeout: 60_000 }, async()=>{
            const { code, text, divergences } = await runInGraphicsThread(new Uint8Array(
                await readFile(new URL(`../test/fixtures/${name}.exe`, import.meta.url))),
            undefined, 0, { memorySize: 256 << 20 });
            assert.deepEqual([code, text, divergences], [0, 'given 40\r\n', []]);
        });
    }
}
