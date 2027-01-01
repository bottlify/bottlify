/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program is taken down whole with its mutexes as they stand - free, held, given back, abandoned
 * by a thread that ended and waited for by one that never had it: whether it ends, which closes its
 * handles first, or is stopped as it runs, as a page that is left does, with every one still open.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApp } from './app.js';
import { at, held, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const RIGHT = 7;
const FOREVER = -1;

/** @param {32 | 64} bits @param {boolean} ends  or it sleeps for good */
const program = (bits, ends)=>widthProgram(bits, {
    imports: { 'KERNEL32.dll': ['CreateMutexA', 'CreateEventA', 'CreateSemaphoreA', 'ReleaseMutex',
        'WaitForSingleObject', 'CreateThread', 'Sleep', 'ExitProcess'] },
    data: { mine: 8, back: 8, left: 8, ended: 8 },
    routines: {
        takes: { args: 1, body: w=>w.call('WaitForSingleObject', [held('left'), FOREVER]) },
        waits: { args: 1, body: w=>w.call('WaitForSingleObject', [held('mine'), FOREVER]) },
    },
}, w=>{
    w.call('CreateMutexA', [0, 0, 0]); // nobody's
    w.call('CreateMutexA', [0, 1, 0]); // the first thread's, and waited for
    w.keep('mine');
    w.call('CreateMutexA', [0, 0, 0]);
    w.keep('back');
    w.call('CreateMutexA', [0, 0, 0]);
    w.keep('left');
    w.call('CreateEventA', [0, 1, 1, 0]);
    w.call('CreateSemaphoreA', [0, 1, 4, 0]);
    w.call('WaitForSingleObject', [held('back'), FOREVER]);
    w.call('ReleaseMutex', [held('back')]);
    w.call('CreateThread', [0, 0, at('takes'), 0, 0, 0]);
    w.keep('ended');
    w.call('WaitForSingleObject', [held('ended'), FOREVER]);
    w.call('CreateThread', [0, 0, at('waits'), 0, 0, 0]);
    w.call('Sleep', [20]);
    ends ? w.call('ExitProcess', [RIGHT]) : w.call('Sleep', [FOREVER]);
});

/** Whether the program has made its event, which it does after its mutexes. @param {any} app */
const isMade = app=>{
    const words = app.debug.tables('kernel')[0]?.metrics?.eventWords;
    return typeof words === 'string' && JSON.parse(words).words > 0;
};

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const cores of [1, 2])
    {
        for (const ends of [true, false])
        {
            test(`mutexes of every kind are taken down with a program that ${ends ? 'ends'
                : 'is stopped'}: ${bits} bits, executors: ${cores}`, { timeout: 60_000 }, async()=>{
                const app = await createApp({ executable: program(bits, ends), exitNotice: false,
                    cpu: { cores, eager: true } });
                const ended = app.run({ timeoutMs: 50_000 }).catch((/** @type {unknown} */ e)=>e);
                if (ends)
                {
                    assert.equal(await ended, RIGHT);
                }
                else
                {
                    for (const until = performance.now() + 20_000; !isMade(app);)
                    {
                        assert.ok(performance.now() < until, 'the program made nothing');
                        await sleep(20);
                    }
                    await sleep(200);
                }
                await app.dispose();
                await ended;
            });
        }
    }
}
