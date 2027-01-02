/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread on another executor that sets an event or releases a semaphore or a mutex somebody waits
 * for goes on without the process's answer (`layers/cpu/internal/posts.js`): what the program sees is what
 * it saw while it waited for that.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { at, held, widthProgram } from '../../../tools/fixtures/width-program.mjs';
import { createApp } from './app.js';

const INFINITE = 0xffffffff;
const ROUNDS = 400;
/** How often each of two takes a mutex the other wants. */
const FIGHTS = 5000;
/** Releases of a semaphore, two at a time. */
const GIVEN = 100;
const SECOND = 2;
const KERNEL = ['CreateThread', 'CreateEventA', 'CreateSemaphoreA', 'SetEvent', 'ResetEvent',
    'ReleaseSemaphore', 'CreateMutexA', 'ReleaseMutex', 'GetLastError', 'WaitForSingleObject',
    'Sleep', 'SetThreadAffinityMask',
    'GetCurrentThread', 'ExitProcess', 'InterlockedIncrement'];

/** @typedef {import('../../../tools/fixtures/width-program.mjs').Writer} Writer */

/** Runs `body` `ROUNDS` times. @param {Writer} w @param {string} name @param {() => void} body */
function rounds(w, name, body){
    w.label(name);
    body();
    w.add(`${name}-left`, INFINITE);
    w.compare(`${name}-left`, 0, 0);
    w.jump('jnz', name);
}

/** The main thread where its calls are another executor's. @param {Writer} w */
function elsewhere(w){
    w.call('GetCurrentThread');
    w.keep('self');
    w.call('SetThreadAffinityMask', [held('self'), SECOND]);
}

/** @param {Writer} w @param {string} routine */
function starts(w, routine){
    w.call('CreateThread', [0, 0, at(routine), 0, 0, 0]);
}

/** @param {Writer} w @param {string} name @param {boolean} [manual] */
function event(w, name, manual = false){
    w.call('CreateEventA', [0, Number(manual), 0, 0]);
    w.keep(name);
}

/** The mutex taken, held a while, given up, and left alone a while. @param {Writer} w
 * @param {string} name @param {number} holding @param {number} away */
function fight(w, name, holding, away){
    const spin = (/** @type {string} */ what, /** @type {number} */ times)=>{
        w.store(`${name}-spin`, 0, times);
        w.label(`${name}-${what}`);
        w.add(`${name}-spin`, INFINITE);
        w.compare(`${name}-spin`, 0, 0);
        w.jump('jnz', `${name}-${what}`);
    };
    w.call('WaitForSingleObject', [held('one'), INFINITE]);
    w.add('count', 1);
    spin('holding', holding);
    w.call('ReleaseMutex', [held('one')]);
    spin('away', away);
}

const u32 = (/** @type {number} */ value)=>[value & 0xff, value >> 8 & 0xff, value >> 16 & 0xff,
    value >>> 24];
const DATA = { 'main-spin': 8, 'worker-spin': 8,
    self: 8, polled: 8, one: 8, other: 8, count: 8, done: 8, taken: 8,
    'main-left': u32(ROUNDS), 'worker-left': u32(ROUNDS) };

/** @type {Record<string, { routines: any, main: (w: Writer) => void }>} */
const PROGRAMS = {
    'two threads that wake each other in turn': {
        routines: { worker: { args: 1, body: (/** @type {Writer} */ w)=>rounds(w, 'worker', ()=>{
            w.call('WaitForSingleObject', [held('one'), INFINITE]);
            w.add('count', 1);
            w.call('SetEvent', [held('other')]);
        }) } },
        main(w){
            event(w, 'one');
            event(w, 'other');
            elsewhere(w);
            starts(w, 'worker');
            rounds(w, 'main', ()=>{
                w.call('SetEvent', [held('one')]);
                w.call('WaitForSingleObject', [held('other'), INFINITE]);
                w.fold();
                w.foldWord('count');
            });
        },
    },
    'a semaphore two threads take from': {
        routines: { worker: { args: 1, body: (/** @type {Writer} */ w)=>{
            w.label('again');
            w.call('WaitForSingleObject', [held('one'), INFINITE]);
            w.call('InterlockedIncrement', [at('count')]);
            w.compare('count', 0, GIVEN * 2);
            w.jump('jnz', 'again');
            w.call('SetEvent', [held('done')]);
            w.jump('jmp', 'again');
        } } },
        main(w){
            w.call('CreateSemaphoreA', [0, 0, GIVEN * 2, 0]);
            w.keep('one');
            event(w, 'done', true);
            elsewhere(w);
            starts(w, 'worker');
            starts(w, 'worker');
            w.store('main-left', 0, GIVEN);
            rounds(w, 'main', ()=>{
                // Both stand in the queue by now.
                w.call('Sleep', [1]);
                w.call('ReleaseSemaphore', [held('one'), 2, 0]);
                w.fold();
            });
            w.call('WaitForSingleObject', [held('done'), INFINITE]);
            w.call('ReleaseSemaphore', [held('one'), GIVEN * 2 + 1, 0]);
            w.fold();
            w.foldWord('count');
        },
    },
    'a mutex given up to one who waits for it, and given up again': {
        routines: { worker: { args: 1, body: (/** @type {Writer} */ w)=>{
            w.label('again');
            w.call('WaitForSingleObject', [held('one'), INFINITE]);
            w.add('taken', 1);
            w.call('ReleaseMutex', [held('one')]);
            w.call('SetEvent', [held('other')]);
            w.call('WaitForSingleObject', [held('done'), INFINITE]);
            w.jump('jmp', 'again');
        } } },
        main(w){
            w.call('CreateMutexA', [0, 0, 0]);
            w.keep('one');
            event(w, 'other');
            event(w, 'done');
            elsewhere(w);
            w.call('WaitForSingleObject', [held('one'), INFINITE]);
            starts(w, 'worker');
            w.store('main-left', 0, 60);
            rounds(w, 'main', ()=>{
                w.call('WaitForSingleObject', [held('one'), 0]);
                w.fold();
                // The worker stands in the queue by now, and has not had it.
                w.call('Sleep', [2]);
                w.foldWord('taken');
                // As often as it was taken, and once more.
                for (let times = 0; times < 3; times++)
                {
                    w.call('ReleaseMutex', [held('one')]);
                    w.fold();
                }
                w.call('GetLastError');
                w.fold();
                w.call('WaitForSingleObject', [held('other'), INFINITE]);
                w.foldWord('taken');
                w.call('WaitForSingleObject', [held('one'), INFINITE]);
                w.fold();
                // It may ask for the next turn now.
                w.call('SetEvent', [held('done')]);
            });
        },
    },
    'one mutex two threads fight for, each of its own pace': {
        routines: { worker: { args: 1, body: (/** @type {Writer} */ w)=>{
            w.store('worker-left', 0, FIGHTS);
            rounds(w, 'worker', ()=>fight(w, 'worker', 3100, 1700));
            w.call('SetEvent', [held('done')]);
        } } },
        main(w){
            w.call('CreateMutexA', [0, 0, 0]);
            w.keep('one');
            event(w, 'done');
            elsewhere(w);
            starts(w, 'worker');
            w.store('main-left', 0, FIGHTS);
            rounds(w, 'main', ()=>fight(w, 'main', 2300, 4100));
            w.call('WaitForSingleObject', [held('done'), INFINITE]);
            w.foldWord('count');
        },
    },
    'an event set for one who waits is not there for the next to ask': {
        routines: { worker: { args: 1, body: (/** @type {Writer} */ w)=>{
            w.label('again');
            w.call('WaitForSingleObject', [held('one'), INFINITE]);
            w.add('taken', 1);
            w.call('SetEvent', [held('other')]);
            w.jump('jmp', 'again');
        } } },
        main(w){
            event(w, 'one');
            event(w, 'other');
            elsewhere(w);
            starts(w, 'worker');
            w.store('main-left', 0, 60);
            rounds(w, 'main', ()=>{
                // The worker stands in the queue by now; on a busy machine it may not yet, and
                // then the event is this thread's own to take, and is set again.
                w.label('asked');
                w.call('Sleep', [2]);
                w.call('SetEvent', [held('one')]);
                w.call('WaitForSingleObject', [held('one'), 0]);
                w.keep('polled');
                w.compare('polled', 0, 0);
                w.jump('jz', 'asked');
                w.foldWord('polled');
                w.call('WaitForSingleObject', [held('other'), INFINITE]);
                w.call('ResetEvent', [held('one')]);
                w.call('WaitForSingleObject', [held('one'), 0]);
                w.fold();
                w.foldWord('taken');
            });
        },
    },
};

/** @param {32 | 64} bits @param {{ routines: any, main: (w: Writer) => void }} program
 * @param {boolean} posts */
async function ran(bits, { routines, main }, posts){
    const app = await createApp({ exitNotice: false, cpu: { cores: 2, eager: true, posts },
        executable: widthProgram(bits, { imports: { 'KERNEL32.dll': KERNEL }, data: DATA,
            routines }, w=>{
            main(w);
            w.exit();
        }) });
    try
    {
        const began = performance.now();
        const code = (await app.run({ timeoutMs: 60_000 })) >>> 0;
        const ms = performance.now() - began;
        const cpu = /** @type {any[]} */ (await app.diagnostics()).find(one=>one.name === 'cpu');
        return { code, ms, posted: cpu.metrics.posted, by: cpu.metrics.answeredByExecutors };
    }
    finally
    {
        await app.dispose();
    }
}

for (const [name, program] of Object.entries(PROGRAMS))
{
    for (const bits of /** @type {const} */ ([32, 64]))
    {
        test(`${name}, ${bits} bits: posted and asked alike`, { timeout: 150_000 }, async()=>{
            const asked = await ran(bits, program, false);
            const posted = await ran(bits, program, true);
            assert.equal(asked.posted, 0);
            assert.ok(posted.posted > 20, `${posted.posted} posted`);
            assert.equal(posted.code, asked.code);
            name.startsWith('a mutex') && assert.ok(posted.by.mutex > 20, `${posted.by.mutex}`);
            process.env.SHOW && console.log(name, bits, 'asked', asked.ms.toFixed(0), 'posted',
                posted.ms.toFixed(0), 'ms,', posted.posted);
        });
    }
}
