/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../modules/core/src/app.js';
import { besideProgram } from '../fixtures/beside-program.mjs';
import { ROWS, at, cell, framesOf } from './threads-beside.mjs';

/** @param {{ calls: number, wait: number, equals: number, turns: number }} shape */
async function ran(shape){
    const app = await createApp({ executable: besideProgram(shape), exitNotice: false,
        cpu: { cores: 1 }, cork: { config: { clock: 'virtual' } } });
    let text = '';
    app.on('output', (/** @type {any} */ said)=>{
        text += said.text;
    });
    assert.equal(await app.run({ maxTurns: Number.MAX_SAFE_INTEGER, timeoutMs: 30_000 }), 0);
    return framesOf(text, shape);
}

test('the program says how long its frames took and when the threads beside it were done',
    async()=>{
        const { frames, done, median, longest } = await ran({ calls: 50, wait: 5, equals: 2,
            turns: 20_000_000 });
        assert.ok(frames > 3 && done !== null && done > 0, `${frames} frames, done in ${done} s`);
        assert.ok(median !== undefined && median >= 5, `a frame sleeps 5 ms: ${median}`);
        assert.ok(longest !== undefined && longest >= median);
        // Main goes on until they are done, so its frames cover their time.
        assert.ok(frames * longest >= 1000 * done, `${frames} of ${longest} ms in ${done} s`);
    });

test('a program without calls counts its frames alone', async()=>{
    const { frames, done, median } = await ran({ calls: 0, wait: 0, equals: 1,
        turns: 5_000_000 });
    assert.ok(frames > 0 && done !== null);
    assert.equal(median, undefined);
});

test('every row names figures its programs give, and no two the same', async()=>{
    const said = Object.values(ROWS).flatMap(({ figures })=>Object.values(figures));
    assert.equal(new Set(said).size, said.length);
    for (const [name, { programs, figures }] of Object.entries(ROWS))
    {
        const { archive, ...shape } = programs[0];
        const given = archive ? { wrong: 0 } : await ran({ ...shape, turns: 2_000_000 });
        assert.deepEqual(Object.keys(figures).filter(figure=>!(figure in given)), [], name);
    }
});

test('a cell is the middle run and every run, one not done the longest, one missing an error', ()=>{
    assert.equal(at([3, 1, 2], 0.5), 2);
    assert.equal(cell([3, 1, 250]), '3.0 (3.0, 1.0, 250)');
    assert.equal(cell([null, 1, null]), 'not done (not done, 1.0, not done)');
    assert.throws(()=>cell([1, NaN]), /no such figure/);
});
