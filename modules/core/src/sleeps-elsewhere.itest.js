/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread on an executor of its own that waits for one object sleeps there with nobody asked
 * (`sched-rust/sleeps.rs`), and the program is none the wiser: who was set is taken once, a wait
 * that ran out says so and not too soon, and one that is stopped or ended while asleep is.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { at, held, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const ROUNDS = 400;
const FOREVER = 0xffffffff;
/** The waits whose length the program measures by its own clock. */
const TIMED = 100;

/** Enough between two calls for its thread to live on an executor of its own.
 * @param {import('../../../tools/fixtures/width-program.mjs').Writer} w */
// mov ecx, 100000; L: sub ecx, 1; jnz L
const works = w=>w.put(0xb9, 0xa0, 0x86, 1, 0, 0x83, 0xe9, 1, 0x75, 0xfb);

/** The first thread and another hand a turn to and fro, by an event one way and a semaphore the
 * other, and now and then wait for what nobody sets. @param {32 | 64} bits */
const turns = bits=>widthProgram(bits, {
    imports: { 'KERNEL32.dll': ['CreateEventA', 'CreateSemaphoreA', 'SetEvent', 'ReleaseSemaphore',
        'WaitForSingleObject', 'CreateThread', 'ExitProcess'] },
    data: { never: 8, go: 8, back: 8, n1: 8, n2: 8, t: 8, late: 8, got: 8 },
    routines: { other: { args: 1, body: w=>{
        w.store('n2', 0, ROUNDS);
        w.label('l2');
        works(w);
        w.call('WaitForSingleObject', [held('go'), FOREVER]);
        w.call('WaitForSingleObject', [held('never'), 2]);
        // WAIT_TIMEOUT, each time.
        w.keep('got');
        w.compare('got', 0, 0x102);
        w.jump('jz', 'ran');
        w.add('late', 1);
        w.label('ran');
        w.call('ReleaseSemaphore', [held('back'), 1, 0]);
        w.add('n2', -1);
        w.jump('jnz', 'l2');
    } } },
}, w=>{
    w.call('CreateEventA', [0, 0, 0, 0]);
    w.keep('never');
    w.call('CreateEventA', [0, 0, 0, 0]);
    w.keep('go');
    w.call('CreateSemaphoreA', [0, 0, 1, 0]);
    w.keep('back');
    w.call('CreateThread', [0, 0, at('other'), 0, 0, 0]);
    w.keep('t');
    w.store('n1', 0, ROUNDS);
    w.label('l1');
    w.call('SetEvent', [held('go')]);
    w.call('WaitForSingleObject', [held('back'), FOREVER]);
    w.add('n1', -1);
    w.jump('jnz', 'l1');
    w.call('WaitForSingleObject', [held('t'), FOREVER]);
    w.call('ExitProcess', [held('late')]);
});

/**
 * The same by sets: the second thread waits for either of two, the second of which comes, and then
 * for both of two. The exit code is how many answers were not the one there is.
 * @param {32 | 64} bits
 */
const setsOf = bits=>widthProgram(bits, {
    imports: { 'KERNEL32.dll': ['CreateEventA', 'CreateSemaphoreA', 'SetEvent', 'ReleaseSemaphore',
        'WaitForSingleObject', 'WaitForMultipleObjects', 'CreateThread', 'ExitProcess'] },
    // Two arrays of handles, one after the other.
    data: { either: bits / 8, go: bits / 8, both: bits / 8, more: bits / 8, back: 8, n1: 8, n2: 8,
        t: 8, wrong: 8, got: 8 },
    routines: { other: { args: 1, body: w=>{
        w.store('n2', 0, ROUNDS);
        w.label('l2');
        works(w);
        w.call('WaitForMultipleObjects', [2, at('either'), 0, FOREVER]);
        w.keep('got');
        w.compare('got', 0, 1);
        w.jump('jz', 'second');
        w.add('wrong', 1);
        w.label('second');
        w.call('ReleaseSemaphore', [held('back'), 1, 0]);
        w.call('WaitForMultipleObjects', [2, at('both'), 1, FOREVER]);
        w.keep('got');
        w.compare('got', 0, 0);
        w.jump('jz', 'whole');
        w.add('wrong', 1);
        w.label('whole');
        w.call('ReleaseSemaphore', [held('back'), 1, 0]);
        w.add('n2', -1);
        w.jump('jnz', 'l2');
    } } },
}, w=>{
    for (const name of ['either', 'go', 'both', 'more'])
    {
        w.call('CreateEventA', [0, 0, 0, 0]);
        w.keep(name);
    }
    w.call('CreateSemaphoreA', [0, 0, 1, 0]);
    w.keep('back');
    w.call('CreateThread', [0, 0, at('other'), 0, 0, 0]);
    w.keep('t');
    w.store('n1', 0, ROUNDS);
    w.label('l1');
    w.call('SetEvent', [held('go')]);
    w.call('WaitForSingleObject', [held('back'), FOREVER]);
    w.call('SetEvent', [held('both')]);
    w.call('SetEvent', [held('more')]);
    w.call('WaitForSingleObject', [held('back'), FOREVER]);
    w.add('n1', -1);
    w.jump('jnz', 'l1');
    w.call('WaitForSingleObject', [held('t'), FOREVER]);
    w.call('ExitProcess', [held('wrong')]);
});

/**
 * What becomes of one asleep there, told in the exit code, a digit each: one suspended and then
 * set goes on only once it is resumed; a wait of 120 ms, longer than it sleeps by itself, lasts
 * so long and no less; one ended while asleep ends, and what is set after is another's to take.
 * @param {32 | 64} bits
 */
const troubled = bits=>widthProgram(bits, {
    imports: { 'KERNEL32.dll': ['CreateEventA', 'SetEvent', 'WaitForSingleObject', 'CreateThread',
        'SuspendThread', 'ResumeThread', 'TerminateThread', 'GetExitCodeThread', 'Sleep',
        'ExitProcess'] },
    data: { go: 8, steps: 8, t: 8, said: 8, code: 8, ready: 8 },
    routines: { other: { args: 1, body: w=>{
        // Waited for once by the process's doing, an object is slept on here.
        for (let turn = 0; turn < 3; turn++)
        {
            works(w);
            w.call('WaitForSingleObject', [held('go'), 1]);
        }
        w.store('ready', 0, 1);
        w.label('asleep');
        w.call('WaitForSingleObject', [held('go'), FOREVER]);
        w.add('steps', 1);
        works(w);
        w.jump('jmp', 'asleep');
    } } },
}, w=>{
    w.call('CreateEventA', [0, 0, 0, 0]);
    w.keep('go');
    w.call('CreateThread', [0, 0, at('other'), 0, 0, 0]);
    w.keep('t');
    /** Until it has gone on so many times. @param {number} steps */
    const comesTo = steps=>{
        w.label(`at${steps}`);
        w.call('Sleep', [1]);
        w.compare('steps', 0, steps);
        w.jump('jnz', `at${steps}`);
    };
    w.label('warms');
    w.call('Sleep', [1]);
    w.compare('ready', 0, 1);
    w.jump('jnz', 'warms');
    for (let turn = 1; turn <= 6; turn++)
    {
        w.call('SetEvent', [held('go')]);
        comesTo(turn);
    }
    w.add('said', 1);
    w.call('SuspendThread', [held('t')]);
    w.call('SetEvent', [held('go')]);
    w.call('Sleep', [30]);
    w.compare('steps', 0, 6);
    w.jump('jnz', 'bad');
    w.add('said', 10);
    w.call('ResumeThread', [held('t')]);
    comesTo(7);
    w.add('said', 100);
    w.call('TerminateThread', [held('t'), 5]);
    w.call('WaitForSingleObject', [held('t'), FOREVER]);
    w.call('GetExitCodeThread', [held('t'), at('code')]);
    w.compare('code', 0, 5);
    w.jump('jnz', 'bad');
    w.add('said', 1000);
    // Not the dead one's: whoever asks next has it.
    w.call('SetEvent', [held('go')]);
    w.call('WaitForSingleObject', [held('go'), 0]);
    w.test();
    w.jump('jnz', 'bad');
    w.add('said', 10000);
    w.label('bad');
    w.call('ExitProcess', [held('said')]);
});

/** A wait there that is longer than its thread sleeps by itself: the exit code is how long it took,
 * in ms. @param {32 | 64} bits */
const long = bits=>widthProgram(bits, {
    imports: { 'KERNEL32.dll': ['CreateEventA', 'WaitForSingleObject', 'CreateThread',
        'GetTickCount', 'ExitProcess'] },
    data: { never: 8, t: 8, took: 8 },
    routines: { other: { args: 1, body: w=>{
        for (let turn = 0; turn < 3; turn++)
        {
            works(w);
            w.call('WaitForSingleObject', [held('never'), 1]);
        }
        w.call('GetTickCount');
        // mov esi, eax; and sub eax, esi: a register both conventions keep over a call
        w.put(0x89, 0xc6);
        w.call('WaitForSingleObject', [held('never'), 120]);
        w.call('GetTickCount');
        w.put(0x29, 0xf0);
        w.keep('took');
    } } },
}, w=>{
    w.call('CreateEventA', [0, 0, 0, 0]);
    w.keep('never');
    w.call('CreateThread', [0, 0, at('other'), 0, 0, 0]);
    w.keep('t');
    w.call('WaitForSingleObject', [held('t'), FOREVER]);
    w.call('ExitProcess', [held('took')]);
});

/** How many of so many waits of 10 ms the program's own clock, read right before each and right
 * after, says were shorter: the exit code. @param {32 | 64} bits */
const timed = bits=>widthProgram(bits, {
    imports: { 'KERNEL32.dll': ['CreateEventA', 'WaitForSingleObject', 'CreateThread',
        'GetTickCount', 'ExitProcess'] },
    data: { never: 8, t: 8, n: 8, got: 8, early: 8, done: 8 },
    routines: { other: { args: 1, body: w=>{
        w.store('n', 0, TIMED);
        w.label('again');
        works(w);
        w.call('GetTickCount');
        w.put(0x89, 0xc6);
        w.call('WaitForSingleObject', [held('never'), 10]);
        w.call('GetTickCount');
        // sub eax, esi; cmp eax, 9; sbb eax, eax; neg eax: 1 where it is below nine
        w.put(0x29, 0xf0, 0x83, 0xf8, 9, 0x19, 0xc0, 0xf7, 0xd8);
        w.keep('got');
        w.compare('got', 0, 0);
        w.jump('jz', 'lasted');
        w.add('early', 1);
        w.label('lasted');
        w.add('n', -1);
        w.jump('jnz', 'again');
        w.store('done', 0, 1);
    } } },
}, w=>{
    w.call('CreateEventA', [0, 0, 0, 0]);
    w.keep('never');
    w.call('CreateThread', [0, 0, at('other'), 0, 0, 0]);
    w.keep('t');
    // Busy, so that the other has an executor of its own.
    w.label('busy');
    works(w);
    w.compare('done', 0, 1);
    w.jump('jnz', 'busy');
    w.call('ExitProcess', [held('early')]);
});

/** What the second executor says it did, once it answers. @param {any} app */
const spentOf = async app=>{
    for (const until = performance.now() + 10_000; performance.now() < until;)
    {
        const { metrics } = (await app.diagnostics())
            .find((/** @type {any} */ { name })=>name === 'cpu');
        const row = metrics.executors.find((/** @type {any} */ one)=>one.index === 1);
        if (row?.spent)
        {
            return row.spent;
        }
        await new Promise(resolve=>setTimeout(resolve, 20));
    }
    return assert.fail('the executor told nothing');
};

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const posts of [true, false])
    {
        test(`a turn handed to and fro between two executors, ${bits} bits, ${posts
            ? 'each asleep by itself' : 'the process asked each time'}`,
        { timeout: 60_000 }, async t=>{
            const app = await createApp({ executable: turns(bits), exitNotice: false,
                cpu: { cores: 2, eager: true, posts } });
            try
            {
                assert.equal(await app.run({ timeoutMs: 50_000 }) >>> 0, 0, 'each wait ran out');
                const said = await spentOf(app);
                t.diagnostic(JSON.stringify(said));
                posts ? assert.ok(said.sleptThrough > ROUNDS / 4,
                    `${said.sleptThrough} slept through`)
                    : assert.equal(said.sleeps, 0);
            }
            finally
            {
                await app.dispose();
            }
        });
    }
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const posts of [true, false])
    {
        const how = `${bits} bits, ${posts ? 'by itself' : 'by the process'}`;
        const cpu = { cores: 2, eager: true, posts };
        test(`a wait for either of two and for both, on an executor of its own: ${how}`,
            { timeout: 60_000 }, async()=>{
                const app = await createApp({ executable: setsOf(bits), exitNotice: false, cpu });
                try
                {
                    assert.equal(await app.run({ timeoutMs: 50_000 }), 0);
                    const { sleptThrough } = await spentOf(app);
                    posts ? assert.ok(sleptThrough > ROUNDS / 4, `${sleptThrough} slept through`)
                        : assert.equal(sleptThrough, 0);
                }
                finally
                {
                    await app.dispose();
                }
            });
        test(`one asleep on an executor of its own is suspended, resumed and ended: ${how}`,
            { timeout: 60_000 }, async()=>{
                // Where each thread runs is the machine's to say: again, till one slept there.
                let slept = 0;
                for (let run = 0; run < (posts ? 8 : 1) && slept < 3; run++)
                {
                    const app = await createApp({ executable: troubled(bits), exitNotice: false,
                        cpu });
                    try
                    {
                        assert.equal(await app.run({ timeoutMs: 50_000 }) >>> 0, 11_111);
                        slept = (await spentOf(app)).sleeps;
                    }
                    finally
                    {
                        await app.dispose();
                    }
                }
                posts && assert.ok(slept >= 3, `${slept} sleeps`);
            });
        test(`the program's own clock says how long each wait there lasted: ${how}`,
            { timeout: 60_000 }, async()=>{
                const app = await createApp({ executable: timed(bits), exitNotice: false, cpu });
                try
                {
                    assert.equal(await app.run({ timeoutMs: 50_000 }) >>> 0, 0,
                        `waits of ${TIMED} the clock has shorter`);
                    const { sleptThrough } = await spentOf(app);
                    posts && assert.ok(sleptThrough > TIMED / 4, `${sleptThrough} slept through`);
                }
                finally
                {
                    await app.dispose();
                }
            });
        test(`a wait there longer than it sleeps by itself lasts as long as was asked: ${how}`,
            { timeout: 60_000 }, async()=>{
                const app = await createApp({ executable: long(bits), exitNotice: false, cpu });
                try
                {
                    const took = await app.run({ timeoutMs: 50_000 }) >>> 0;
                    assert.ok(took >= 119 && took < 1000, `${took} ms`);
                }
                finally
                {
                    await app.dispose();
                }
            });
    }
}
