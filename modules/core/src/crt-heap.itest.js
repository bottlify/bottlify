/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The C runtime's heap calls in a whole process: which of them the guest's own code answers, and
 * what a report says of those that came to the host.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { held, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const TIMES = 100;

/** A program that makes, grows and frees a block of `size`, and one of zeros, over and over.
 * @param {32 | 64} bits @param {number} size */
const program = (bits, size)=>widthProgram(bits, {
    imports: { 'msvcrt.dll': ['malloc', 'free', 'calloc', 'realloc'],
        'KERNEL32.dll': ['ExitProcess'] },
    data: { block: 8, left: 8 },
}, w=>{
    w.store('left', 0, TIMES);
    w.label('again');
    w.call('malloc', [size]);
    w.keep('block');
    w.call('realloc', [held('block'), size + 8]);
    w.keep('block');
    w.call('free', [held('block')]);
    w.call('calloc', [1, size]);
    w.keep('block');
    w.call('free', [held('block')]);
    w.add('left', -1);
    w.compare('left', 0, 0);
    w.jump('jnz', 'again');
    w.exit();
});

/** What the report says of each call: its kinds and how many.
 * @param {32 | 64} bits @param {number} size @returns {Promise<Record<string, string>>} */
async function handed(bits, size){
    const app = await createApp({ executable: program(bits, size), windows: 'win7',
        exitNotice: false });
    try
    {
        await app.run({ timeoutMs: 60_000 });
        const { heapHanded } = /** @type {any[]} */ (await app.diagnostics('win32'))
            .find(layer=>layer.name === 'win32').metrics;
        return Object.fromEntries(Object.entries(heapHanded).map(([call, line])=>
            [call, line.replace(/ in [^;]*/g, '')]));
    }
    finally
    {
        await app.dispose();
    }
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`${bits} bits: a report says why each of malloc's calls came to the host`, async()=>{
        const small = await handed(bits, 24);
        assert.equal(small.malloc, 'cache empty or full 1', 'the first alone finds no cell');
        assert.equal(small.calloc, undefined);
        assert.equal(small['free of C'], undefined);
        const long = await handed(bits, 5000);
        assert.equal(long.malloc, `to 16 KB ${TIMES}`);
        assert.equal(long.calloc, `to 16 KB ${TIMES}`);
        assert.equal(long['realloc of C'], `to 16 KB ${TIMES}`);
        assert.equal(long['free of C'], `to 16 KB ${2 * TIMES}`);
    });
}
