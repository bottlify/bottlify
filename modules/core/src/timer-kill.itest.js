/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * timeKillEvent under TIME_KILL_SYNCHRONOUS answers once the timer's routine has returned: what
 * the routine uses is the program's to free from then.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { at, held, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const TIME_PERIODIC = 1;
const TIME_KILL_SYNCHRONOUS = 0x100;
const INFINITE = 0xffffffff;

for (const [bits, cores] of /** @type {[32 | 64, number][]} */ ([[32, 1], [64, 1], [32, 2], [64, 2]]))
{
    for (const flags of [TIME_KILL_SYNCHRONOUS, TIME_KILL_SYNCHRONOUS | TIME_PERIODIC])
    {
        test(`a timer killed while its routine sleeps, flags 0x${flags.toString(16)}: ${bits} bits,`
            + ` executors: ${cores}`, { timeout: 60_000 }, async t=>{
            const app = await createApp({ exitNotice: false, executable: widthProgram(bits, {
                imports: { 'KERNEL32.dll': ['CreateEventA', 'SetEvent', 'WaitForSingleObject',
                    'Sleep', 'ExitProcess'], 'WINMM.dll': ['timeSetEvent', 'timeKillEvent'] },
                data: { begun: 8, timer: 8, returned: 4 },
                routines: { routine: { args: 5, body: w=>{
                    w.call('SetEvent', [held('begun')]);
                    w.call('Sleep', [30]);
                    w.store('returned', 0, 7);
                } } },
            }, w=>{
                w.call('CreateEventA', [0, 0, 0, 0]);
                w.keep('begun');
                w.call('timeSetEvent', [5, 0, at('routine'), 0, flags]);
                w.keep('timer');
                w.call('WaitForSingleObject', [held('begun'), INFINITE]);
                w.call('timeKillEvent', [held('timer')]);
                w.fold();
                w.foldWord('returned');
                w.exit();
            }), cpu: { cores, eager: cores > 1 } });
            t.after(()=>app.dispose());
            assert.equal(await app.run({ timeoutMs: 30_000 }), 7);
        });
    }
}
