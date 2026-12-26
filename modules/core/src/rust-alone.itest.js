/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program under `emitRust: 'alone'`, where no thread that runs it has an emitter: what it needs
 * translated is a translator's to make, and nothing of it is a loss.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { threadsProgram } from '../../../tools/fixtures/threads-program.mjs';

/** @param {Record<string, unknown>} config  cork's @param {number} [cores] */
async function run(config, cores = 3){
    const app = await createApp({
        executable: threadsProgram({ rounds: 400, threads: 3, turns: 4 * 4096 }),
        imagePath: 'C:\\threads.exe', cpu: { cores }, cork: { config } });
    /** @type {string[]} */
    const losses = [];
    app.on('loss', (/** @type {any} */ { api, detail })=>losses.push(`${api}: ${detail}`));
    try
    {
        const ended = await app.run({ maxTurns: Infinity });
        const own = /** @type {any} */ (app.debug.tables().find(
            (/** @type {any} */ layer)=>layer.name === 'cpu')).metrics.cork;
        return { ended, losses, own };
    }
    finally
    {
        await app.dispose();
    }
}

for (const cores of [1, 3])
{
    test(`threads on ${cores} executors run by the Rust's code alone, and to the same end`,
        { timeout: 60_000 }, async()=>{
            const alone = await run({ emitRust: 'alone', worker: true }, cores);
            const usual = await run({ worker: true }, cores);
            assert.deepEqual(alone.ended, usual.ended);
            assert.deepEqual(alone.losses, []);
            assert.ok(alone.own.regions > 0, 'and translated code ran it');
            assert.deepEqual(alone.own.refused ?? {}, {});
        });
}

test('with no translator to make its code the program runs interpreted, and that is said',
    { timeout: 60_000 }, async()=>{
        const { losses } = await run({ emitRust: 'alone', worker: false }, 1);
        assert.ok(losses.some(loss=>/no translator/.test(loss)), losses.join('; '));
    });
