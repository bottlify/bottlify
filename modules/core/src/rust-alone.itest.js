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
import { widthProgram } from '../../../tools/fixtures/width-program.mjs';

/** A loop that calls the host each turn: the stub it goes through is as hot as the loop.
 * @param {32 | 64} bits */
const callsProgram = bits=>widthProgram(bits, {
    imports: { 'KERNEL32.dll': ['GetACP', 'ExitProcess'] },
    data: { left: [0x40, 0x42, 0x0f, 0] } }, w=>{
    w.label('turn');
    w.call('GetACP');
    w.fold();
    w.add('left', -1);
    w.compare('left', 0, 0);
    w.jump('jnz', 'turn');
    w.exit();
});

/** @param {Record<string, unknown>} config  cork's @param {number} [cores]
 * @param {Uint8Array} [executable] */
async function run(config, cores = 3,
    executable = threadsProgram({ rounds: 400, threads: 3, turns: 4 * 4096 }))
{
    const app = await createApp({ executable, imagePath: 'C:\\program.exe', cpu: { cores },
        cork: { config } });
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
            const usual = await run({ emitRust: false, worker: true }, cores);
            assert.deepEqual(alone.ended, usual.ended);
            assert.deepEqual(alone.losses, []);
            assert.ok(alone.own.regions > 0, 'and translated code ran it');
            assert.deepEqual(alone.own.refused ?? {}, {});
        });
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`a program of ${bits} bits that calls the host in a loop: the Rust's code runs it all`,
        { timeout: 60_000 }, async()=>{
            const program = callsProgram(bits);
            const alone = await run({ emitRust: 'alone', worker: true }, 1, program);
            const usual = await run({ emitRust: false, worker: true }, 1, program);
            assert.deepEqual(alone.ended, usual.ended);
            assert.deepEqual(alone.losses, []);
            // A module no engine takes is said here alone: its code is interpreted.
            assert.deepEqual(alone.own.refused ?? {}, {});
            const { retired, interpreted } = alone.own;
            assert.ok(retired > interpreted, `${retired} translated, ${interpreted} not`);
        });
}

test('with no translator to make its code the program runs interpreted, and that is said',
    { timeout: 60_000 }, async()=>{
        const { losses } = await run({ emitRust: 'alone', worker: false }, 1);
        assert.ok(losses.some(loss=>/no translator/.test(loss)), losses.join('; '));
    });
