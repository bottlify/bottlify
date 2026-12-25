/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { mallocOf, priceLine, readingLine, sizesLine } from './jsc-owners.mjs';

const TOOL = fileURLToPath(new URL('./jsc-owners.mjs', import.meta.url));
const MB = 1048576;
const reading = (/** @type {any} */ over)=>({ name: 'collected', rss: 1000 * MB, code: 80 * MB,
    bottle: 400 * MB, malloc: 470 * MB, heap: { live: 50 * MB, held: 90 * MB, extra: 1024 * MB },
    wasm: { modules: 3, held: 40 * MB, alive: 42 * MB }, ...over });

test('Bun\'s dump of malloc is read by its size classes alone, what is held of each', ()=>{
    const malloc = mallocOf(['      blocks of size           peak          total        current',
        '                   8            664            868            600',
        '               16384            232            321            200',
        '                huge              1              1              1', '',
        '           allocated       20155552       36875200       20155552',
        '        malloc_count         407450'].join('\n'));
    assert.deepEqual(malloc, { bytes: 8 * 600 + 16384 * 200, count: 800,
        sizes: [[8, 600], [16384, 200]] });
    assert.equal(sizesLine(malloc, 1), '3 MB by size class in 800 allocations: 16384 x 200');
});

test('a reading\'s parts add up to what is resident', ()=>{
    assert.equal(readingLine(reading({})), 'collected: resident 1000 MB: the bottle 400, malloc and'
        + ' the heaps 470, machine code 80, the rest 50; JS heap 50 live of 90, extra 1024; wasm'
        + ' 40.0 held in 3 modules, 42.0 alive');
});

test('the price of wasm is what went with it, and none is given where none went', ()=>{
    const after = reading({ malloc: 310 * MB, code: 40 * MB,
        wasm: { modules: 0, held: 0, alive: 2 * MB } });
    assert.equal(priceLine(reading({}), after), 'the price of 40.0 MB of wasm let go of:'
        + ' 160 MB of malloc (4.0 a byte), 40 MB of machine code (1.0 a byte)');
    assert.match(priceLine(after, after), /not measured/);
});

test('without a Bun that runs, a bottle or a place it says so and fails, with no figure', ()=>{
    for (const args of [[], ['--bun', '/nowhere/bun'], ['--bun', process.execPath]])
    {
        const { stdout, stderr, status } = spawnSync(process.execPath, [TOOL, ...args],
            { encoding: 'utf8' });
        assert.equal(status, 1, args.join(' '));
        assert.match(stderr, /^not measured: /, args.join(' '));
        assert.equal(stdout, '');
    }
});
