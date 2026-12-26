/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread ended or suspended by another while an executor runs it: the one that ends it goes on,
 * the thread stops where its executor's slice does, and the calls it makes until then are
 * answered or dropped, never the engine's fault.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { at, held, u32, widthProgram } from '../../../tools/fixtures/width-program.mjs';

/** @typedef {import('../../../tools/fixtures/width-program.mjs').Writer} Writer */

/** Under load a round takes up to half a second. */
const ROUNDS = 50;
const INFINITE = 0xffffffff;
const EXIT_CODE = 5;
const CREATE_SUSPENDED = 4;

/** What the thread does till it is ended. @type {Record<string, (w: Writer) => void>} */
const LIVES = {
    'computes': w=>w.add('spun', 1),
    'calls the host': w=>w.call('GetProcessVersion', [0]),
    'wakes others': w=>w.call('SetEvent', [held('event')]),
    'gives its turn away': w=>w.call('SwitchToThread'),
    'sleeps': w=>w.call('Sleep', [1]),
    // A call the host holds on a promise.
    'waits on its messages': w=>w.call('MsgWaitForMultipleObjects', [0, 0, 0, 1, 0x4ff]),
};

/** What is done to it, once it runs. @type {Record<string, (w: Writer) => void>} */
const ENDS = {
    'TerminateThread': w=>{
        w.call('TerminateThread', [held('thread'), EXIT_CODE]);
        w.fold();
        w.call('WaitForSingleObject', [held('thread'), INFINITE]);
        w.fold();
        w.call('GetExitCodeThread', [held('thread'), at('code')]);
        w.foldWord('code');
    },
    'SuspendThread and ResumeThread, then TerminateThread': w=>{
        w.call('SuspendThread', [held('thread')]);
        w.fold();
        w.call('ResumeThread', [held('thread')]);
        w.fold();
        w.call('TerminateThread', [held('thread'), EXIT_CODE]);
        w.call('WaitForSingleObject', [held('thread'), INFINITE]);
        w.fold();
    },
    'SuspendThread, then TerminateThread': w=>{
        w.call('SuspendThread', [held('thread')]);
        w.fold();
        w.call('TerminateThread', [held('thread'), EXIT_CODE]);
        w.fold();
        w.call('WaitForSingleObject', [held('thread'), INFINITE]);
        w.foldWord('none');
    },
};

/** @param {Record<string, number[]>} answers  each end's, as they are folded */
const foldedOf = answers=>(/** @type {string} */ end)=>Array.from({ length: ROUNDS },
    ()=>answers[end]).flat().reduce((sum, one)=>Math.imul(sum, 31) + one >>> 0, 0);
const expectedOf = foldedOf({ 'TerminateThread': [1, 0, EXIT_CODE],
    'SuspendThread and ResumeThread, then TerminateThread': [0, 1, 0],
    'SuspendThread, then TerminateThread': [0, 1, 0] });

for (const [bits, cores] of /** @type {[32 | 64, number][]} */ (
    [[32, 1], [64, 1], [32, 2], [64, 2], [32, 3], [64, 3]]))
{
    for (const [life, live] of Object.entries(LIVES))
    {
        for (const [end, done] of Object.entries(ENDS))
        {
            test(`${end} of one that ${life}: ${bits} bits, executors: ${cores}`,
                { timeout: 60_000 }, async t=>{
                    const app = await createApp({ exitNotice: false,
                        cpu: { cores, eager: cores > 1 },
                        executable: widthProgram(bits, {
                            imports: { 'KERNEL32.dll': ['CreateThread', 'TerminateThread',
                                'SuspendThread', 'WaitForSingleObject', 'GetExitCodeThread',
                                'GetProcessVersion', 'SwitchToThread', 'ResumeThread',
                                'SetThreadAffinityMask', 'GetCurrentThread', 'CreateEventA',
                                'SetEvent',
                                'CloseHandle', 'Sleep', 'ExitProcess'],
                            'USER32.dll': ['MsgWaitForMultipleObjects'] },
                            data: { thread: 8, other: 8, self: 8, event: 8, ran: 8,
                                spun: 4, code: 4,
                                none: 4, spin: 4,
                                left: u32(ROUNDS) },
                            routines: {
                                life: { args: 1, body: w=>{
                                    w.call('SetEvent', [held('ran')]);
                                    w.label('on');
                                    live(w);
                                    w.jump('jmp', 'on');
                                } },
                                // Another beside it, so that the main thread is not alone.
                                beside: { args: 1, body: w=>{
                                    w.label('on');
                                    w.call('WaitForSingleObject', [held('event'), 2]);
                                    w.call('GetProcessVersion', [0]);
                                    w.jump('jmp', 'on');
                                } },
                            },
                        }, w=>{
                            for (const name of ['event', 'ran'])
                            {
                                w.call('CreateEventA', [0, 0, 0, 0]);
                                w.keep(name);
                            }
                            w.call('CreateThread', [0, 0, at('beside'), 0, 0, 0]);
                            w.keep('other');
                            // The one ended on the process's own executor, where its calls are
                            // answered, and the one that ends it on another where there is one.
                            w.call('GetCurrentThread');
                            w.keep('self');
                            w.call('SetThreadAffinityMask', [held('self'), cores > 1 ? 2 : 1]);
                            w.label('round');
                            w.call('CreateThread', [0, 0, at('life'), 0, CREATE_SUSPENDED, 0]);
                            w.keep('thread');
                            w.call('SetThreadAffinityMask', [held('thread'), 1]);
                            w.call('ResumeThread', [held('thread')]);
                            w.call('WaitForSingleObject', [held('ran'), INFINITE]);
                            // At a moment of its call that changes from round to round.
                            w.copy('left', 0, 'spin');
                            w.label('spinning');
                            w.add('spin', -1);
                            w.compare('spin', 0, 0);
                            w.jump('jnz', 'spinning');
                            done(w);
                            w.call('CloseHandle', [held('thread')]);
                            w.add('left', -1);
                            w.compare('left', 0, 0);
                            w.jump('jnz', 'round');
                            // With a thread of its own still running elsewhere.
                            w.exit();
                        }) });
                    t.after(()=>app.dispose());
                    assert.equal(await app.run({ timeoutMs: 40_000 }) >>> 0, expectedOf(end));
                });
        }
    }
}

for (const [bits, cores] of /** @type {[32 | 64, number][]} */ (
    [[32, 2], [64, 2], [32, 3], [64, 3]]))
{
    test(`ExitProcess on another executor as the first thread makes its calls: ${bits} bits,`
        + ` executors: ${cores}`, { timeout: 60_000 }, async()=>{
        for (let spin = 1; spin <= 10; spin++)
        {
            const app = await createApp({ exitNotice: false, cpu: { cores, eager: true },
                executable: widthProgram(bits, {
                    imports: { 'KERNEL32.dll': ['CreateThread', 'SetThreadAffinityMask', 'Sleep',
                        'GetCurrentThread', 'ResumeThread', 'GetProcessVersion', 'ExitProcess'] },
                    data: { self: 8, thread: 8, spin: u32(spin * 97) },
                    routines: { leaves: { args: 1, body: w=>{
                        w.label('spinning');
                        w.call('GetProcessVersion', [0]);
                        w.add('spin', -1);
                        w.compare('spin', 0, 0);
                        w.jump('jnz', 'spinning');
                        w.call('ExitProcess', [EXIT_CODE]);
                    } } },
                }, w=>{
                    w.call('GetCurrentThread');
                    w.keep('self');
                    w.call('SetThreadAffinityMask', [held('self'), 1]);
                    w.call('CreateThread', [0, 0, at('leaves'), 0, CREATE_SUSPENDED, 0]);
                    w.keep('thread');
                    w.call('SetThreadAffinityMask', [held('thread'), 2]);
                    w.call('ResumeThread', [held('thread')]);
                    w.label('on');
                    w.call('GetProcessVersion', [0]);
                    w.call('Sleep', [0]);
                    w.jump('jmp', 'on');
                }) });
            assert.equal(await app.run({ timeoutMs: 20_000 }), EXIT_CODE);
            await app.dispose();
        }
    });
}
