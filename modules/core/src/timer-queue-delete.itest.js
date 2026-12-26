/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * No callback of a queue's timer begins once its deletion is over: answered, where it waits for
 * the callbacks (INVALID_HANDLE_VALUE), or its completion event set. With neither, those already
 * handed over still run, as the documentation has it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { at, held, widthProgram } from '../../../tools/fixtures/width-program.mjs';

/** @typedef {import('../../../tools/fixtures/width-program.mjs').Writer} Writer */

const TIMERS = 4;
const ROUNDS = 5;
const INFINITE = 0xffffffff;

/** The timers of a round deleted, each way. @type {Record<string, (w: Writer) => void>} */
const WAYS = {
    'DeleteTimerQueueTimer, waiting': w=>{
        for (let one = 0; one < TIMERS; one++)
        {
            w.call('DeleteTimerQueueTimer', [held('queue'), held(`timer${one}`), -1]);
        }
    },
    'DeleteTimerQueueTimer and its event': w=>{
        for (let one = 0; one < TIMERS; one++)
        {
            w.call('DeleteTimerQueueTimer', [held('queue'), held(`timer${one}`), held('over')]);
            w.call('WaitForSingleObject', [held('over'), INFINITE]);
        }
    },
    'DeleteTimerQueueEx, waiting': w=>w.call('DeleteTimerQueueEx', [held('queue'), -1]),
    'DeleteTimerQueueEx and its event': w=>{
        w.call('DeleteTimerQueueEx', [held('queue'), held('over')]);
        w.call('WaitForSingleObject', [held('over'), INFINITE]);
    },
};

for (const [bits, cores] of /** @type {[32 | 64, number][]} */ ([[32, 1], [64, 1], [32, 2], [64, 2]]))
{
    for (const [way, remove] of Object.entries(WAYS))
    {
        test(`no callback begins after ${way}: ${bits} bits, executors: ${cores}`,
            { timeout: 60_000 }, async t=>{
                const executable = widthProgram(bits, {
                    imports: { 'KERNEL32.dll': ['CreateTimerQueue', 'CreateTimerQueueTimer',
                        'DeleteTimerQueueTimer', 'DeleteTimerQueueEx', 'CreateEventA',
                        'WaitForSingleObject', 'Sleep', 'ExitProcess'] },
                    data: { queue: 8, over: 8, begun: 4, then: 4, none: 4,
                        ...Object.fromEntries(Array.from({ length: TIMERS },
                            (_, one)=>[`timer${one}`, 8])) },
                    // Longer than the period: callbacks wait their turn as the deletion comes.
                    routines: { beat: { args: 2, body: w=>{
                        w.add('begun', 1);
                        w.call('Sleep', [7]);
                    } } },
                }, w=>{
                    w.call('CreateEventA', [0, 0, 0, 0]);
                    w.keep('over');
                    for (let round = 0; round < ROUNDS; round++)
                    {
                        w.call('CreateTimerQueue');
                        w.keep('queue');
                        w.store('begun', 0, 0);
                        for (let one = 0; one < TIMERS; one++)
                        {
                            w.call('CreateTimerQueueTimer', [at(`timer${one}`), held('queue'),
                                at('beat'), 0, 1 + one, 3, 0]);
                        }
                        w.call('Sleep', [40]);
                        remove(w);
                        w.copy('begun', 0, 'then');
                        w.call('Sleep', [30]);
                        w.foldSame('begun', 'then');
                        w.foldSame('begun', 'none');
                    }
                    w.exit();
                });
                const app = await createApp({ executable, exitNotice: false,
                    cpu: { cores, eager: cores > 1 } });
                t.after(()=>app.dispose());
                // A round: 1, the count stood still, and 0, there was one.
                const expected = Array.from({ length: ROUNDS }, ()=>[1, 0]).flat()
                    .reduce((sum, one)=>Math.imul(sum, 31) + one >>> 0, 0);
                assert.equal(await app.run({ timeoutMs: 40_000 }) >>> 0, expected);
            });
    }
}
