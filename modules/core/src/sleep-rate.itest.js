/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How many waits of so many milliseconds a program that makes one after another has in a second,
 * as a game that limits its frames so counts on: on the clock its own instructions move, so that
 * nothing but the waits' own ends is in the figure.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { at, held, u32, widthProgram } from '../../../tools/fixtures/width-program.mjs';

/** @typedef {import('../../../tools/fixtures/width-program.mjs').Writer} Writer */

const WAITS = 60;
const INFINITE = 0xffffffff;
const INVALID = 0xffffffff;
const QS_ALLINPUT = 0x4ff;
const WM_USER = 0x400;
const OPEN_EXISTING = 3;
const PIPE_ACCESS_INBOUND = 1;

const IMPORTS = {
    'KERNEL32.dll': ['Sleep', 'SleepEx', 'WaitForSingleObject', 'WaitForMultipleObjects',
        'CreateEventA', 'SetEvent', 'CreateThread', 'CreateIoCompletionPort',
        'GetQueuedCompletionStatus', 'CreateMailslotA', 'ReadFile', 'CreateNamedPipeA',
        'CreateFileA', 'WaitNamedPipeA', 'GetTickCount', 'ExitProcess'],
    'USER32.dll': ['MsgWaitForMultipleObjects', 'MsgWaitForMultipleObjectsEx',
        'SendMessageTimeoutA', 'CreateWindowExA'],
};
const DATA = { never: 8, made: 8, port: 8, slot: 8, pipe: 8, window: 8, answer: 8, bytes: 8,
    rest: 8, left: u32(WAITS) };
const TEXT = { slotName: '\\\\.\\mailslot\\rate', pipeName: '\\\\.\\pipe\\rate', kind: 'STATIC' };

/** A thread with a window, which it never looks after. */
const ROUTINES = { owner: { args: 1, body: (/** @type {Writer} */ w)=>{
    w.call('CreateWindowExA', [0, at('kind'), 0, 0, 0, 0, 9, 9, 0, 0, 0, 0]);
    w.keep('window');
    w.call('SetEvent', [held('made')]);
    w.call('Sleep', [INFINITE]);
} } };

/** Each way to wait: its call, and what is made for it before.
 * @type {Record<string, { wait: (w: Writer, ms: number) => void,
 *     before?: (w: Writer, ms: number) => void }>} */
const WAYS = {
    Sleep: { wait: (w, ms)=>w.call('Sleep', [ms]) },
    SleepEx: { wait: (w, ms)=>w.call('SleepEx', [ms, 1]) },
    WaitForSingleObject: { wait: (w, ms)=>w.call('WaitForSingleObject', [held('never'), ms]) },
    WaitForMultipleObjects: { wait: (w, ms)=>
        w.call('WaitForMultipleObjects', [1, at('never'), 0, ms]) },
    GetQueuedCompletionStatus: {
        before(w){
            w.call('CreateIoCompletionPort', [w.long ? -1 : INVALID, 0, 0, 0]);
            w.keep('port');
        },
        wait: (w, ms)=>w.call('GetQueuedCompletionStatus',
            [held('port'), at('bytes'), at('answer'), at('window'), ms]),
    },
    'a mailslot\'s ReadFile': {
        before(w, ms){
            w.call('CreateMailslotA', [at('slotName'), 0, ms, 0]);
            w.keep('slot');
        },
        wait: w=>w.call('ReadFile', [held('slot'), at('answer'), 4, at('bytes'), 0]),
    },
    WaitNamedPipe: {
        before(w){
            // Its one instance is taken.
            w.call('CreateNamedPipeA', [at('pipeName'), PIPE_ACCESS_INBOUND, 0, 1, 0, 0, 0, 0]);
            w.keep('pipe');
            w.call('CreateFileA', [at('pipeName'), 0x40000000, 0, 0, OPEN_EXISTING, 0, 0]);
        },
        wait: (w, ms)=>w.call('WaitNamedPipeA', [at('pipeName'), ms]),
    },
    'MsgWaitForMultipleObjects of nothing': { wait: (w, ms)=>
        w.call('MsgWaitForMultipleObjects', [0, 0, 0, ms, QS_ALLINPUT]) },
    'MsgWaitForMultipleObjects of an event': { wait: (w, ms)=>
        w.call('MsgWaitForMultipleObjects', [1, at('never'), 0, ms, QS_ALLINPUT]) },
    'MsgWaitForMultipleObjects of an event and input': { wait: (w, ms)=>
        w.call('MsgWaitForMultipleObjects', [1, at('never'), 1, ms, QS_ALLINPUT]) },
    MsgWaitForMultipleObjectsEx: { wait: (w, ms)=>
        w.call('MsgWaitForMultipleObjectsEx', [0, 0, ms, QS_ALLINPUT, 0]) },
    SendMessageTimeout: {
        before(w){
            w.call('CreateThread', [0, 0, at('owner'), 0, 0, 0]);
            w.call('WaitForSingleObject', [held('made'), INFINITE]);
        },
        wait: (w, ms)=>w.call('SendMessageTimeoutA',
            [held('window'), WM_USER, 0, 0, 0, ms, at('answer')]),
    },
};

/**
 * What `WAITS` rounds of `round` last by the program's own clock.
 *
 * @param {import('node:test').TestContext} t @param {32 | 64} bits @param {number} cores
 * @param {(w: Writer) => void} before @param {(w: Writer) => void} round
 */
async function lastingOf(t, bits, cores, before, round){
    const executable = widthProgram(bits, { imports: IMPORTS, data: DATA, text: TEXT,
        routines: ROUTINES }, w=>{
        for (const event of ['never', 'made'])
        {
            w.call('CreateEventA', [0, 0, 0, 0]);
            w.keep(event);
        }
        before(w);
        // From a wait's end: the first begins anywhere in a millisecond.
        w.call('Sleep', [1]);
        w.call('GetTickCount');
        w.put(0x89, 0xc3); // mov ebx, eax
        w.label('again');
        round(w);
        w.add('left', -1);
        w.compare('left', 0, 0);
        w.jump('jnz', 'again');
        w.call('GetTickCount');
        w.put(0x29, 0xd8); // sub eax, ebx
        w.fold();
        w.exit();
    });
    const app = await createApp({ executable, exitNotice: false,
        cork: { config: { clock: 'virtual' } }, cpu: { cores, eager: cores > 1 } });
    t.after(()=>app.dispose());
    return app.run({ timeoutMs: 40_000 });
}

const MACHINES = /** @type {[32 | 64, number][]} */ ([[32, 1], [64, 1], [32, 3], [64, 3]]);

for (const [bits, cores] of MACHINES)
{
    const machine = `${bits} bits, executors: ${cores}`;
    for (const [way, { wait, before = ()=>{} }] of Object.entries(WAYS))
    {
        test(`${way} by 1, 5 and 16 ms, one after another, lasts that each: ${machine}`,
            { timeout: 60_000 }, async t=>{
                for (const ms of [1, 5, 16])
                {
                    assert.equal(await lastingOf(t, bits, cores, w=>before(w, ms),
                        w=>wait(w, ms)), WAITS * ms, `${ms} ms`);
                }
            });
    }

    for (const [way, args] of /** @type {[string, any[]][]} */ ([
        ['Sleep', [held('rest')]],
        ['MsgWaitForMultipleObjects', [0, 0, 0, held('rest'), QS_ALLINPUT]],
    ]))
    {
        test(`5 ms of work and ${way} for what is left of 16 make a frame of 16 ms: ${machine}`,
            { timeout: 60_000 }, async t=>{
                const FRAME_MS = 16;
                // What is left is no whole number of the run loop's looks (`IDLE_LOOK_MS`).
                const WORK_MS = 5;
                const sinceFrame = (/** @type {Writer} */ w)=>{
                    w.call('GetTickCount');
                    w.put(0x29, 0xf0); // sub eax, esi
                };
                assert.equal(await lastingOf(t, bits, cores, ()=>{}, w=>{
                    w.call('GetTickCount');
                    w.put(0x89, 0xc6); // mov esi, eax
                    w.label('work');
                    sinceFrame(w);
                    w.put(0x83, 0xf8, WORK_MS, 0x19, 0xc0); // cmp eax, WORK_MS; sbb eax, eax
                    w.test();
                    w.jump('jnz', 'work');
                    sinceFrame(w);
                    w.put(0xf7, 0xd8, 0x83, 0xc0, FRAME_MS); // neg eax; add eax, FRAME_MS
                    w.keep('rest');
                    w.call(way, args);
                }), WAITS * FRAME_MS);
            });
    }
}
