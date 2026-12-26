/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An executor keeps its slice until its time is out or a thread is to have the turn: what it is
 * told of that (`Bell.GO_ON`) is nobody else's to write. A word of Cellar's laid over it ended a
 * slice whenever a thread slept, the program ran on, and no other figure showed it.
 *
 * Run alone, by `npm run test:realtime`: with the processors taken, slices run out before
 * anybody sleeps, and the broken figure comes down to the sound one's.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as later } from 'node:timers/promises';
import { createApp } from './app.js';
import { figuresOf } from './process/figures.js';
import { at, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const REALTIME = process.env.BOTTLIFY_REALTIME === '1';
const ALONE = 'judged alone, by npm run test:realtime';

/** So many wakes of the sleeper, each ending a slice of the busy one's, are judged. */
const WAKES = 100;
/** Slices given back before their time, a wake: under 0.01 measured, 1.8 with the word lost. */
const MOST_RELEASED = 0.5;

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`a thread that computes beside one that sleeps keeps its slices: ${bits} bits`,
        { timeout: 60_000, skip: REALTIME ? false : ALONE }, async t=>{
            const SLEEP_MS = 5;
            const app = await createApp({ exitNotice: false,
                executable: widthProgram(bits, {
                    imports: { 'KERNEL32.dll': ['CreateThread', 'Sleep', 'ExitProcess'] },
                    routines: { busy: { args: 1, body: w=>{
                        w.label('on');
                        w.jump('jmp', 'on');
                    } } },
                }, w=>{
                    w.call('CreateThread', [0, 0, at('busy'), 0, 0, 0]);
                    w.label('again');
                    w.call('Sleep', [SLEEP_MS]);
                    w.jump('jmp', 'again');
                }),
                // Both on the second executor, so that a wake has its slice ended.
                cpu: { cores: 2, eager: true, placement: 'beside' } });
            t.after(()=>app.dispose());
            app.run({ maxTurns: Infinity }).catch(()=>{});
            /** How the second executor's slices ended up to now. */
            const ended = async()=>{
                for (;;)
                {
                    const { processes: [{ figures }] } = /** @type {any} */ (
                        await figuresOf('executors', app));
                    const row = figures['cpu.executors']?.[0];
                    if (row?.spent && !row.waiting)
                    {
                        return { ...row.spent.ends };
                    }
                    await later(20);
                }
            };
            let from = await ended();
            while (from.stopped === 0)
            {
                await later(20);
                from = await ended();
            }
            let to = from;
            while (to.stopped - from.stopped < WAKES)
            {
                await later(100);
                to = await ended();
            }
            const released = (to.released - from.released) / (to.stopped - from.stopped);
            assert.ok(released < MOST_RELEASED, `${released.toFixed(2)} slices given back a wake: ${
                JSON.stringify(to)} from ${JSON.stringify(from)}`);
        });
}
