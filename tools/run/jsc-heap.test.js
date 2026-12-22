/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { heapLine } from './jsc-heap.mjs';

const TOOL = fileURLToPath(new URL('./jsc-heap.mjs', import.meta.url));
const MB = 1048576;

test('held is the capacity less what lies outside the heap, at its most; live likewise', ()=>{
    const reading = (/** @type {number} */ live, /** @type {number} */ capacity)=>
        ({ heapSize: (live + 800) * MB, heapCapacity: (capacity + 800) * MB,
            extraMemorySize: 800 * MB, rss: 300 * MB });
    assert.equal(heapLine({ steps: 5000, seconds: 5,
        readings: [reading(50, 100), reading(54, 394), reading(40, 90)] }),
    '1000 calls a second; JS heap: 54 MB live, 394 MB held (most of 3 readings); rss 300 MB;'
        + ' extraMemorySize 800 MB, which we do not understand yet');
});

test('without a Bun that runs it says so and fails, and gives no figure', ()=>{
    for (const args of [[], ['--bun', '/nowhere/bun'], ['--bun', process.execPath]])
    {
        const { stdout, stderr, status } = spawnSync(process.execPath, [TOOL, ...args],
            { encoding: 'utf8' });
        assert.equal(status, 1, args.join(' '));
        assert.match(stderr, /^not measured: /, args.join(' '));
        assert.equal(stdout, '');
    }
});
