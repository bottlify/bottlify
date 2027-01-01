/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * SuspendThread answers once the other thread stands (`suspended-stands.itest.js`), which its
 * caller waits for: here where that one is in a call of its own, holds a mutex or suspends the
 * caller at the same time. None of them may keep the caller for good, and none may move on.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { at, held, u32, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const RIGHT = 0x77;
const MOVED = 0x100;
const ROUNDS = 200;
const FOREVER = -1;

/** @typedef {import('../../../tools/fixtures/width-program.mjs').Writer} Writer */

/** Some tens of microseconds of the caller's own. @param {Writer} w @param {string} label */
const pause = (w, label)=>{
    w.put(0xb9, ...u32(20_000)); //                      mov ecx, 20000
    w.label(label);
    w.put(0x83, 0xe9, 1); //                             sub ecx, 1
    w.jump('jnz', label);
};

const IMPORTS = { 'KERNEL32.dll': ['CreateThread', 'SuspendThread', 'ResumeThread', 'Sleep',
    'ExitProcess', 'GetProcessTimes', 'CreateMutexA', 'ReleaseMutex', 'WaitForSingleObject'] };

/** What the other thread does, round after round, past counting. */
const WORK = /** @type {Record<string, (w: Writer) => void>} */ ({
    'calls the host': w=>w.call('GetProcessTimes', [FOREVER, at('times'), at('times'),
        at('times'), at('times')]),
    sleeps: w=>w.call('Sleep', [1]),
    'takes a mutex': w=>{
        w.call('WaitForSingleObject', [held('mutex'), FOREVER]);
        w.add('inside', 1);
        w.call('ReleaseMutex', [held('mutex')]);
    },
});

/** @param {32 | 64} bits @param {string} does */
const stopped = (bits, does)=>widthProgram(bits, { imports: IMPORTS,
    data: { thread: 8, count: 8, was: 8, rounds: 8, mutex: 8, inside: 8, times: 32 },
    routines: { works: { args: 1, body: w=>{
        w.label('again');
        w.add('count', 1);
        WORK[does](w);
        w.jump('jmp', 'again');
    } } } }, w=>{
    w.store('rounds', 0, ROUNDS);
    w.call('CreateMutexA', [0, 0, 0]);
    w.keep('mutex');
    w.call('CreateThread', [0, 0, at('works'), 0, 0, 0]);
    w.keep('thread');
    w.label('round');
    w.call('Sleep', [0]);
    w.call('SuspendThread', [held('thread')]);
    w.copy('count', 0, 'was');
    // One who stands with the mutex keeps it: asked for, it is not had, and nobody is hung.
    w.call('WaitForSingleObject', [held('mutex'), 0]);
    w.test();
    w.jump('jnz', 'kept');
    w.call('ReleaseMutex', [held('mutex')]);
    w.label('kept');
    pause(w, 'looks');
    w.compareWords('count', 'was');
    w.jump('jnz', 'moved');
    w.call('ResumeThread', [held('thread')]);
    w.call('WaitForSingleObject', [held('mutex'), FOREVER]);
    w.call('ReleaseMutex', [held('mutex')]);
    w.add('rounds', -1);
    w.jump('jnz', 'round');
    w.compare('count', 0, 0);
    w.jump('jz', 'moved');
    w.call('ExitProcess', [RIGHT]);
    w.label('moved');
    w.call('ExitProcess', [MOVED]);
});

/** Two threads that suspend and resume each other, and the first, which resumes either when both
 * stand, as Windows leaves them too. @param {32 | 64} bits */
const eachOther = bits=>{
    const routine = (/** @type {string} */ other, /** @type {string} */ left)=>({ args: 1,
        body: (/** @type {Writer} */ w)=>{
            w.label('again');
            w.call('SuspendThread', [held(other)]);
            w.call('ResumeThread', [held(other)]);
            w.add(left, -1);
            w.jump('jnz', 'again');
        } });
    return widthProgram(bits, { imports: IMPORTS,
        data: { one: 8, two: 8, ones: 8, twos: 8 },
        routines: { first: routine('two', 'ones'), second: routine('one', 'twos') } }, w=>{
        w.store('ones', 0, ROUNDS);
        w.store('twos', 0, ROUNDS);
        w.call('CreateThread', [0, 0, at('first'), 0, 4, 0]); //  CREATE_SUSPENDED
        w.keep('one');
        w.call('CreateThread', [0, 0, at('second'), 0, 4, 0]);
        w.keep('two');
        for (const thread of ['one', 'two'])
        {
            w.label(`wake-${thread}`);
            w.call('ResumeThread', [held('one')]);
            w.call('ResumeThread', [held('two')]);
            w.call('WaitForSingleObject', [held(thread), 1]);
            w.test();
            w.jump('jnz', `wake-${thread}`);
        }
        w.call('ExitProcess', [RIGHT]);
    });
};

/** @type {[string, (bits: 32 | 64) => Uint8Array][]} */
const PROGRAMS = [...Object.keys(WORK).map(does=>/** @type {[string, any]} */ ([
    `a suspended thread that ${does} stands`, (/** @type {32 | 64} */ bits)=>stopped(bits, does)])),
['two threads that suspend each other both go on', eachOther]];

for (const [what, program] of PROGRAMS)
{
    for (const bits of /** @type {const} */ ([32, 64]))
    {
        for (const cores of [1, 2, 3])
        {
            test(`${what}: ${bits} bits, executors: ${cores}`, { timeout: 60_000 }, async()=>{
                const app = await createApp({ executable: program(bits), exitNotice: false,
                    cpu: { cores, eager: true } });
                try
                {
                    assert.equal((await app.run({ timeoutMs: 50_000 })) >>> 0, RIGHT);
                }
                finally
                {
                    await app.dispose();
                }
            });
        }
    }
}
