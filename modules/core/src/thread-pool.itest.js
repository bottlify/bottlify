/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The thread pool in a program of each width, on one executor and on two: a work item that
 * queues another, a timer queue's timer, a registered wait, a CreateThreadpoolWork and a file's
 * completion, whose routine takes the most arguments. Each routine leaves what it was handed,
 * whole, and the program ends with their sum.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { callProgram } from '../../../tools/fixtures/call-program.mjs';

const INFINITE = 0xffffffff;
const WT_EXECUTEONLYONCE = 8;
const GENERIC_WRITE = 0x40000000;
const CREATE_ALWAYS = 2;
const FILE_FLAG_OVERLAPPED = 0x40000000;

/** @param {32 | 64} bits */
const poolProgram = bits=>callProgram({
    bits,
    imports: { 'KERNEL32.dll': ['CreateEventA', 'SetEvent', 'QueueUserWorkItem', 'Sleep',
        'CreateTimerQueueTimer', 'RegisterWaitForSingleObject', 'CreateThreadpoolWork',
        'SubmitThreadpoolWork', 'WaitForThreadpoolWorkCallbacks', 'CreateFileA',
        'CreateThreadpoolIo', 'StartThreadpoolIo', 'WriteFile'] },
    cells: ['item', 'nested', 'timed', 'waited', 'worked', 'moved', 'object', 'expected'],
    variables: ['event', 'timer', 'wait', 'work', 'file', 'io'],
    data: { overlapped: new Array(40).fill(0),
        path: [...'C:\\pool.bin\0'].map(c=>c.charCodeAt(0)) },
    routines: {
        item: { count: 1, adds: { item: 0 },
            then: p=>p.call('QueueUserWorkItem', p.routine('nested'), p.parameter(0x20), 0) },
        // Leaving its argument on the stack: a routine declared cdecl, which the loop bears.
        nested: { count: 1, cdecl: true, adds: { nested: 0 } },
        timed: { count: 2, adds: { timed: 0 } },
        waited: { count: 2, adds: { waited: 0 } },
        worked: { count: 3, adds: { worked: 1 } },
        // The fifth, the bytes moved; the sixth, the object.
        moved: { count: 6, adds: { moved: 4, object: 5 } },
    },
    main: p=>{
        p.call('CreateEventA', 0, 0, 0, 0);
        p.keep('event');
        p.call('QueueUserWorkItem', p.routine('item'), p.parameter(1), 0);
        p.call('CreateTimerQueueTimer', p.at('timer'), 0, p.routine('timed'),
            p.parameter(0x300), 10, 0, 0);
        p.call('RegisterWaitForSingleObject', p.at('wait'), { of: 'event' }, p.routine('waited'),
            p.parameter(0x4000), INFINITE, WT_EXECUTEONLYONCE);
        p.call('SetEvent', { of: 'event' });
        p.call('CreateThreadpoolWork', p.routine('worked'), p.parameter(0x50000), 0);
        p.keep('work');
        p.call('SubmitThreadpoolWork', { of: 'work' });
        p.call('WaitForThreadpoolWorkCallbacks', { of: 'work' }, 0);
        p.call('CreateFileA', p.at('path'), GENERIC_WRITE, 0, 0, CREATE_ALWAYS,
            FILE_FLAG_OVERLAPPED, 0);
        p.keep('file');
        p.call('CreateThreadpoolIo', { of: 'file' }, p.routine('moved'), 0, 0);
        p.keep('io');
        p.call('StartThreadpoolIo', { of: 'io' });
        p.call('WriteFile', { of: 'file' }, p.at('path'), 6, 0, p.at('overlapped'));
        p.call('Sleep', 300);
        // The object the last routine was handed is this one: less it, nothing is left.
        p.load(0, { of: 'io' });
        p.bytes.push(...p.long ? [0x48] : [], 0xf7, 0xd8); // neg eax
        p.keep('expected');
    },
});

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const cores of [1, 2])
    {
        test(`work items, a timer, a wait and a work run on the pool's threads, ${bits}-bit, ${
            cores} executor${cores > 1 ? 's' : ''}`, { timeout: 120_000 }, async()=>{
            const app = await createApp({ windows: 'auto',
                executable: poolProgram(bits), cpu: { cores } });
            try
            {
                const code = await app.run({ timeoutMs: 60_000 });
                assert.equal((code >>> 0).toString(16), bits === 64 ? '5054327' : '54327');
            }
            finally
            {
                await app.dispose();
            }
        });
    }
}
