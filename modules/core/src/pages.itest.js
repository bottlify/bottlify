/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a program draws from blocks it committed by the page reaches the GPU as it wrote it,
 * its devices in the graphics worker (`test/fixtures/src/pages.c`): a 64 KB frame with a
 * page never committed was read there as zeros, with nothing said. At 32 bits and at 64.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInGraphicsThread } from './host/graphics-thread.fixture.js';

/** @param {Float32Array | Uint16Array} values */
const bytesOf = values=>new Uint8Array(values.buffer);

/** What the program writes, by what draws it; the last vertex's place where a range is long. */
const LOOK = Object.entries({
    'OpenGL\'s texels': Uint8Array.from({ length: 16 }, (_, i)=>i * 3 + 7),
    'its vertices': bytesOf(Float32Array.from({ length: 24 }, (_, i)=>(i % 2
        ? (i >> 1) % 4 * 0.25 - 0.4375 : (i >> 1) % 3 * 0.5 - 0.375))),
    'its indices': bytesOf(Uint16Array.from({ length: 12 }, (_, i)=>11 - i)),
    'Direct3D 9\'s vertices': bytesOf(Float32Array.of(998, 998 % 44, 0.5, 1)),
    'its indexed vertices': bytesOf(Float32Array.of(1998, 998 % 44, 0.5, 1)),
    'its indices, at the draw\'s end': bytesOf(Uint16Array.from({ length: 9 },
        (_, i)=>(9981 + i) * 7 % 999)),
});

/** OpenGL in Rust hands the GPU indices of its own making. */
const REMADE = 'its indices';

for (const [bits, rust] of /** @type {const} */ ([[32, undefined], [64, undefined],
    [32, 'direct3d'], [64, 'direct3d']]))
{
    test(`a ${bits}-bit program's memory beside pages never committed is drawn as it wrote it${
        rust ? ', OpenGL in JavaScript' : ''}`,
    { timeout: 120000 }, async()=>{
        const { code, text, divergences, seen } = await runInGraphicsThread(new Uint8Array(
            readFileSync(new URL(`../test/fixtures/pages${bits}.exe`, import.meta.url))),
        LOOK.map(([, bytes])=>bytes), 0, rust ? { graphics: { rust } } : {});
        assert.deepEqual(LOOK.filter((_, i)=>!seen[i]).map(([what])=>what)
            .filter(what=>rust || what !== REMADE), [],
        `not given to the GPU as written:\n${text}`);
        assert.deepEqual(divergences, []);
        assert.equal(code, 0, text);
        assert.ok(!text.includes('FAIL'), text);
    });
}
