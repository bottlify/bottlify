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
const WAIT_IO_COMPLETION = 0xc0;
const RESTS = 100;
const FOREVER = 0xffffffff;
/** The waits whose length the program measures by its own clock. */
const TIMED = 30;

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
 * The waits a queued call may end: the second thread waits for either of two and then for one,
 * each signalled; for one where a call is queued to it instead; then so that none ends it, one
 * queued before the signal; and that one ends the next at once. The exit code is how many answers
 * were not the one there is, or the calls not as many as were queued.
 * @param {32 | 64} bits
 */
const alertable = bits=>widthProgram(bits, {
    imports: { 'KERNEL32.dll': ['CreateEventA', 'CreateSemaphoreA', 'SetEvent', 'ReleaseSemaphore',
        'WaitForSingleObject', 'WaitForSingleObjectEx', 'WaitForMultipleObjectsEx', 'QueueUserAPC',
        'CreateThread', 'SetThreadAffinityMask', 'ExitProcess'] },
    // An array of handles: the two after one another.
    data: { never: bits / 8, go: bits / 8, back: 8, n1: 8, n2: 8, t: 8, wrong: 8, got: 8, ran: 8 },
    routines: {
        called: { args: 1, body: w=>w.add('ran', 1) },
        other: { args: 1, body: w=>{
            /** @param {string} step @param {number} answer */
            const answers = (step, answer)=>{
                w.keep('got');
                w.compare('got', 0, answer);
                w.jump('jz', step);
                w.add('wrong', 1);
                w.label(step);
                w.call('ReleaseSemaphore', [held('back'), 1, 0]);
            };
            w.store('n2', 0, ROUNDS);
            w.label('l2');
            works(w);
            w.call('WaitForMultipleObjectsEx', [2, at('never'), 0, FOREVER, 1]);
            answers('either', 1);
            w.call('WaitForSingleObjectEx', [held('go'), FOREVER, 1]);
            answers('signalled', 0);
            w.call('WaitForSingleObjectEx', [held('go'), FOREVER, 1]);
            answers('called', WAIT_IO_COMPLETION);
            w.call('WaitForSingleObjectEx', [held('go'), FOREVER, 0]);
            answers('not called', 0);
            w.call('WaitForSingleObjectEx', [held('never'), FOREVER, 1]);
            answers('called then', WAIT_IO_COMPLETION);
            w.add('n2', -1);
            w.jump('jnz', 'l2');
        } } },
}, w=>{
    for (const name of ['never', 'go'])
    {
        w.call('CreateEventA', [0, 0, 0, 0]);
        w.keep(name);
    }
    w.call('CreateSemaphoreA', [0, 0, 5, 0]);
    w.keep('back');
    w.call('CreateThread', [0, 0, at('other'), 0, 0, 0]);
    w.keep('t');
    // Two that take turns are kept together; this one is to be elsewhere.
    w.call('SetThreadAffinityMask', [held('t'), 2]);
    w.store('n1', 0, ROUNDS);
    w.label('l1');
    const set = ()=>w.call('SetEvent', [held('go')]);
    const queue = ()=>w.call('QueueUserAPC', [at('called'), held('t'), 0]);
    const goesOn = ()=>w.call('WaitForSingleObject', [held('back'), FOREVER]);
    for (const step of [[set], [set], [queue], [queue, set], []])
    {
        step.forEach(one=>one());
        goesOn();
    }
    w.add('n1', -1);
    w.jump('jnz', 'l1');
    w.call('WaitForSingleObject', [held('t'), FOREVER]);
    w.compare('ran', 0, 2 * ROUNDS);
    w.jump('jz', 'all');
    w.add('wrong', 10000);
    w.label('all');
    w.call('ExitProcess', [held('wrong')]);
});

/**
 * Sleeps, on their thread's own executor: each lasts as long as was asked by the program's clock
 * and no less, one of no alertable kind answers 0, and a queued call ends an alertable one. The
 * exit code is how many were otherwise, or the calls not as many as were queued.
 * @param {32 | 64} bits
 */
const rests = bits=>widthProgram(bits, {
    imports: { 'KERNEL32.dll': ['CreateEventA', 'CreateSemaphoreA', 'ReleaseSemaphore',
        'WaitForSingleObject', 'Sleep', 'SleepEx', 'GetTickCount', 'QueueUserAPC', 'CreateThread',
        'SetThreadAffinityMask', 'ExitProcess'] },
    data: { back: 8, n1: 8, n2: 8, t: 8, wrong: 8, got: 8, ran: 8 },
    routines: {
        called: { args: 1, body: w=>w.add('ran', 1) },
        other: { args: 1, body: w=>{
            w.store('n2', 0, RESTS);
            w.label('l2');
            works(w);
            w.call('GetTickCount');
            // mov esi, eax; after the sleep sub eax, esi; sub eax, 3; shr eax, 31: 1 for less
            w.put(0x89, 0xc6);
            w.call('Sleep', [3]);
            w.call('GetTickCount');
            w.put(0x29, 0xf0, 0x83, 0xe8, 3, 0xc1, 0xe8, 31);
            w.test();
            w.jump('jz', 'long enough');
            w.add('wrong', 1);
            w.label('long enough');
            w.call('SleepEx', [1, 0]);
            w.keep('got');
            w.compare('got', 0, 0);
            w.jump('jz', 'over');
            w.add('wrong', 1);
            w.label('over');
            w.call('ReleaseSemaphore', [held('back'), 1, 0]);
            w.call('SleepEx', [20_000, 1]);
            w.keep('got');
            w.compare('got', 0, WAIT_IO_COMPLETION);
            w.jump('jz', 'called');
            w.add('wrong', 1);
            w.label('called');
            w.add('n2', -1);
            w.jump('jnz', 'l2');
        } } },
}, w=>{
    w.call('CreateSemaphoreA', [0, 0, 1, 0]);
    w.keep('back');
    w.call('CreateThread', [0, 0, at('other'), 0, 0, 0]);
    w.keep('t');
    w.call('SetThreadAffinityMask', [held('t'), 2]);
    w.store('n1', 0, RESTS);
    w.label('l1');
    w.call('WaitForSingleObject', [held('back'), FOREVER]);
    w.call('QueueUserAPC', [at('called'), held('t'), 0]);
    w.add('n1', -1);
    w.jump('jnz', 'l1');
    w.call('WaitForSingleObject', [held('t'), FOREVER]);
    w.compare('ran', 0, RESTS);
    w.jump('jz', 'all');
    w.add('wrong', 10000);
    w.label('all');
    w.call('ExitProcess', [held('wrong')]);
});

/**
 * Waits whose time runs out, each timed by the program's own clocks: of 3 ms, none is told of less
 * than 2, as one begins amid a millisecond. The exit code is how many were.
 * @param {32 | 64} bits
 */
const timed = bits=>widthProgram(bits, {
    imports: { 'KERNEL32.dll': ['CreateEventA', 'CreateSemaphoreA', 'WaitForSingleObject',
        'WaitForMultipleObjects', 'GetTickCount', 'QueryPerformanceCounter', 'CreateThread',
        'SetThreadAffinityMask', 'ExitProcess'], 'WINMM.dll': ['timeGetTime'] },
    // Two handles one after the other.
    data: { event: bits / 8, other: bits / 8, semaphore: 8, count: 8, t: 8, n: 8, wrong: 8 },
    routines: { other: { args: 1, body: w=>{
        const clocks = { GetTickCount: 2, timeGetTime: 2, QueryPerformanceCounter: 2_000_000 };
        /** @param {string} clock  its low dword into EAX */
        const read = clock=>{
            w.call(clock, clock === 'QueryPerformanceCounter' ? [at('count')] : []);
            clock === 'QueryPerformanceCounter' && w.load('count');
        };
        const waits = {
            event: ()=>w.call('WaitForSingleObject', [held('event'), 3]),
            semaphore: ()=>w.call('WaitForSingleObject', [held('semaphore'), 3]),
            set: ()=>w.call('WaitForMultipleObjects', [2, at('event'), 0, 3]),
        };
        w.store('n', 0, TIMED);
        w.label('again');
        works(w);
        for (const [clock, least] of Object.entries(clocks))
        {
            for (const [name, wait] of Object.entries(waits))
            {
                read(clock);
                // mov esi, eax: kept over a call by both conventions
                w.put(0x89, 0xc6);
                wait();
                read(clock);
                // sub eax, esi; sub eax, least; shr eax, 31: 1 where it is less
                w.put(0x29, 0xf0, 0x2d, ...[0, 8, 16, 24].map(by=>least >>> by & 0xff),
                    0xc1, 0xe8, 31);
                w.test();
                w.jump('jz', `${clock} ${name}`);
                w.add('wrong', 1);
                w.label(`${clock} ${name}`);
            }
        }
        w.add('n', -1);
        w.jump('jnz', 'again');
    } } },
}, w=>{
    for (const name of ['event', 'other'])
    {
        w.call('CreateEventA', [0, 0, 0, 0]);
        w.keep(name);
    }
    w.call('CreateSemaphoreA', [0, 0, 1, 0]);
    w.keep('semaphore');
    w.call('CreateThread', [0, 0, at('other'), 0, 0, 0]);
    w.keep('t');
    w.call('SetThreadAffinityMask', [held('t'), 2]);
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

/** One whose executor is lost in its wait, so that it goes on past it, and that waits for the same
 * event again, set a while later. The exit code is what the wait for its end answered.
 * @param {32 | 64} bits */
const left = bits=>widthProgram(bits, {
    imports: { 'KERNEL32.dll': ['CreateEventA', 'SetEvent', 'WaitForSingleObject', 'CreateThread',
        'SetThreadAffinityMask', 'Sleep', 'ExitProcess'] },
    data: { go: 8, t: 8, got: 8, ready: 8 },
    routines: { other: { args: 1, body: w=>{
        w.call('WaitForSingleObject', [held('go'), 1]);
        works(w);
        w.store('ready', 0, 1);
        w.call('WaitForSingleObject', [held('go'), FOREVER]);
        w.call('WaitForSingleObject', [held('go'), FOREVER]);
    } } },
}, w=>{
    w.call('CreateEventA', [0, 0, 0, 0]);
    w.keep('go');
    w.call('CreateThread', [0, 0, at('other'), 0, 0, 0]);
    w.keep('t');
    w.call('SetThreadAffinityMask', [held('t'), 2]);
    w.label('opens');
    w.call('Sleep', [10]);
    w.compare('ready', 0, 1);
    w.jump('jnz', 'opens');
    w.call('Sleep', [500]);
    w.call('SetEvent', [held('go')]);
    w.call('WaitForSingleObject', [held('t'), 3000]);
    w.keep('got');
    w.call('ExitProcess', [held('got')]);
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

/** How often threads slept by themselves, and how often to the end, as a report has it: whether or
 * not the executor is there yet. @param {any} app */
const sleepsOf = async app=>{
    const { metrics } = (await app.diagnostics())
        .find((/** @type {any} */ { name })=>name === 'cpu');
    const { wait, waitSet, sleep } = metrics.answeredByExecutors
        ?? { wait: 0, waitSet: 0, sleep: 0 };
    return { sleeps: metrics.sleepsByExecutors, through: wait + waitSet + sleep,
        asked: metrics.waitsAsked };
};

/** What the second executor says it did, once it answers. @param {any} app */
const spentOf = async app=>{
    for (const until = performance.now() + 10_000; performance.now() < until;)
    {
        const { metrics } = (await app.diagnostics())
            .find((/** @type {any} */ { name })=>name === 'cpu');
        const row = metrics.executors.find((/** @type {any} */ one)=>one.index === 1);
        if (row?.spent)
        {
            // The process counts the same for its report, whether or not the executor is there.
            const { wait, waitSet } = metrics.answeredByExecutors ?? { wait: 0, waitSet: 0 };
            assert.equal(metrics.sleepsByExecutors, row.spent.sleeps);
            assert.equal(wait + waitSet, row.spent.sleptThrough);
            assert.ok(Math.abs(metrics.sleptByExecutorsMs - row.spent.sleptMs)
                <= 1 + row.spent.sleeps / 20);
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
        for (const [name, executable] of /** @type {const} */ ([
            ['a wait for either of two and for both', setsOf],
            ['waits that a queued call ends, or does not', alertable],
            ['sleeps, as long as was asked', rests],
            ["waits whose time ran out, as long by the program's clocks", timed]]))
        {
            test(`${name}, on an executor of its own: ${how}`, { timeout: 60_000 }, async()=>{
                const app = await createApp({ executable: executable(bits), exitNotice: false,
                    cpu });
                try
                {
                    assert.equal(await app.run({ timeoutMs: 50_000 }), 0);
                    const { through } = await sleepsOf(app);
                    posts ? assert.ok(through > RESTS / 2, `${through} slept through`)
                        : assert.equal(through, 0);
                }
                finally
                {
                    await app.dispose();
                }
            });
        }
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
                        slept = (await sleepsOf(app)).sleeps;
                    }
                    finally
                    {
                        await app.dispose();
                    }
                }
                posts && assert.ok(slept >= 3, `${slept} sleeps`);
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

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`an executor lost as its thread slept there leaves nobody in the queue, ${bits} bits`,
        { timeout: 60_000 }, async()=>{
            const app = await createApp({ executable: left(bits), exitNotice: false,
                cpu: { cores: 2, eager: true, executorWorker: new URL(
                    './layers/cpu/internal/executor-waiting.fixture.js', import.meta.url).href } });
            /** @type {string[]} */
            const losses = [];
            app.on('loss', (/** @type {any} */ event)=>losses.push(String(event?.detail ?? '')));
            try
            {
                assert.equal(await app.run({ timeoutMs: 50_000 }), 0, 'its thread has the event');
                assert.ok(losses.some(one=>one.includes('broken as its thread slept')),
                    `${losses}`);
            }
            finally
            {
                await app.dispose();
            }
        });
}
