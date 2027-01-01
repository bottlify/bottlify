/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Direct3D 7 from a 64-bit program in the graphics worker (`test/fixtures/src/d3d7_64.c` says
 * which calls), by the core in Rust and by the JavaScript: what it draws from memory past 4 GiB,
 * from a texture it locked and from what ProcessVertices made reaches the worker's device.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInGraphicsThread } from './host/graphics-thread.fixture.js';

const FIXTURE = new URL('../test/fixtures/d3d7_64.exe', import.meta.url);

/** The first vertex drawn by order, by indices, from the image's own data and of those processed:
 * x, y, z, rhw. */
const VERTICES = [[8.25, 8, 0.5, 1], [8.5, 8, 0.5, 1], [8.75, 8, 0.5, 1],
    [320, 240, 0.25, 1]].map(floats=>
    new Uint8Array(Float32Array.of(...floats).buffer));
/** The texture's second row, as the program wrote it. */
const TEXELS = new Uint8Array(Uint32Array.from({ length: 4 }, (_, x)=>
    0xffc00000 | x << 8 | 1).buffer);

for (const rust of /** @type {const} */ ([undefined, false]))
{
    const by = rust === false ? 'JavaScript' : 'Rust';
    test(`a 64-bit program draws with Direct3D 7 in ${by}, from memory past 4 GiB`,
        { timeout: 120000 }, async()=>{
            const look = [...VERTICES, TEXELS];
            const { code, text, divergences, seen, by: drew } = await runInGraphicsThread(
                new Uint8Array(await readFile(FIXTURE)), look, 0, { graphics: { rust } });
            assert.ok(!text.includes('FAIL'), text);
            assert.equal(code, 0, text);
            assert.deepEqual(divergences, []);
            assert.deepEqual(seen, look.map(()=>true), text);
            assert.equal(drew, `d3d7 in ${by}: 1`);
        });
}
