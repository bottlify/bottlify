/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A 64-bit program whose image may not be moved, as games ship, lies past 4 GiB with its code, its
 * data and its window procedure. Each drawing API makes its device in the graphics worker for it,
 * and what it draws from the image and from memory past 4 GiB reaches the worker's device.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fixedPastFourGiB } from './fixed-base.fixture.js';
import { runInGraphicsThread } from './host/graphics-thread.fixture.js';

/** @param {number[]} values */
const floats = (...values)=>new Uint8Array(Float32Array.of(...values).buffer);

/** By the fixture: bytes the device is to be given, the image's own first where it draws them. */
const PROGRAMS = /** @type {const} */ ({
    d3d7_64: [floats(8.75, 8, 0.5, 1), floats(8.25, 8, 0.5, 1)],
    d3d9_64: [floats(32, 4, 0.5, 1), floats(8.25, 8, 0.5, 1)],
    gl64: [floats(0.625, -0.625), floats(0.125, 0.375, 0.875, 1)],
    d3d11_64: [floats(0, 0.4375, 0.5, 1)],
});

for (const [name, look] of Object.entries(PROGRAMS))
{
    for (const rust of [undefined, false])
    {
        test(`${name} at its base past 4 GiB draws in the graphics worker, ${rust === false
            ? 'in JavaScript' : 'as a run that says nothing'}`, { timeout: 120000 }, async()=>{
            const image = fixedPastFourGiB(new Uint8Array(await readFile(
                new URL(`../test/fixtures/${name}.exe`, import.meta.url))));
            const { code, text, divergences, seen, graphics } = await runInGraphicsThread(image,
                [...look], 0, { graphics: { rust } });
            assert.ok(!text.includes('FAIL'), text);
            assert.equal(code, 0, text);
            assert.deepEqual(divergences, []);
            assert.deepEqual(seen, look.map(()=>true), text);
            // An address cut to its low half would lie nowhere.
            assert.equal(graphics.worker.lent.unplaced, 0, JSON.stringify(graphics.worker.lent));
        });
    }
}
