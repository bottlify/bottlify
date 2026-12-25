/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The guest's waits, sets and releases (`sync-guest.js`) against the host's
 * own at both widths: seeded programs over events, mutexes and semaphores,
 * whose every answer, last error and previous count folds into the exit code;
 * a mutex between two threads, each known by its own block; and threads on
 * several executors counting under one. The same program with every call in
 * the host (`win32.handleWords: false`) must end alike, the guest's crossing
 * fewer. Then the calls that change nothing beside them: a sleep of zero, the
 * pseudo-handles, GetVersion and MulDiv.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { at, held, random, run, widthProgram } from '../../../../../../tools/fixtures/width-program.mjs';

const CROSSED = /!(WaitForSingleObject|SetEvent|ResetEvent|ReleaseMutex|ReleaseSemaphore)$/;
const IN_HOST = { win32: { handleWords: false } };
const [WAIT_TIMEOUT, ERROR_NOT_OWNER, FOREVER] = [0x102, 288, 0xffffffff];
const EVENTS = ['event0', 'event1', 'event2'];
const MUTEXES = ['mutex0', 'mutex1'];
const SEMAPHORES = ['semaphore0', 'semaphore1'];
const ALL = [...EVENTS, ...MUTEXES, ...SEMAPHORES];
/** What a call is made on, one in eight times an object of another kind. */
const OPS = /** @type {[string, string[]][]} */ ([['SetEvent', EVENTS], ['SetEvent', EVENTS],
    ['ResetEvent', EVENTS], ['ReleaseMutex', MUTEXES], ['ReleaseMutex', MUTEXES],
    ['ReleaseSemaphore', SEMAPHORES], ['ReleaseSemaphore', SEMAPHORES], ['poll', ALL],
    ['poll', ALL], ['poll', ALL], ['poll', ALL], ['null', ALL], ['close', ALL]]);

/** @param {number} seed @param {number} count @param {32 | 64} bits */
function syncProgram(seed, count, bits){
    const pick = random(seed);
    const of = (/** @type {any[]} */ list)=>list[pick(list.length)];
    return widthProgram(bits, {
        imports: { 'KERNEL32.dll': ['CreateEventA', 'CreateMutexA', 'CreateSemaphoreA',
            'WaitForSingleObject', 'SetEvent', 'ResetEvent', 'ReleaseMutex', 'ReleaseSemaphore',
            'CloseHandle', 'GetLastError', 'SetLastError', 'ExitProcess'] },
        data: { ...Object.fromEntries(ALL.map(name=>[name, 8])), previous: 8 },
    }, w=>{
        const create = (/** @type {string} */ name)=>{
            const maximum = 1 + pick(4);
            if (EVENTS.includes(name))
            {
                w.call('CreateEventA', [0, pick(2), pick(2), 0]);
            }
            else if (MUTEXES.includes(name))
            {
                w.call('CreateMutexA', [0, pick(2), 0]);
            }
            else
            {
                w.call('CreateSemaphoreA', [0, pick(maximum + 1), maximum, 0]);
            }
            w.keep(name);
        };
        ALL.forEach(create);
        for (let i = 0; i < count; i++)
        {
            const [op, kind] = of(OPS);
            const name = of(pick(8) === 0 ? ALL : kind);
            if (op === 'close')
            {
                // Closed, used once as it is, and another made in its place.
                w.call('CloseHandle', [held(name)]);
                w.fold();
                w.call('WaitForSingleObject', [held(name), 0]);
                w.fold();
                create(name);
                continue;
            }
            w.call('SetLastError', [7]);
            if (op === 'poll')
            {
                w.call('WaitForSingleObject', [held(name), pick(6) === 0 ? 1 : 0]);
            }
            else if (op === 'null')
            {
                w.call('WaitForSingleObject', [0, of([0, 1, FOREVER])]);
            }
            else if (op === 'ReleaseSemaphore')
            {
                w.store('previous', 0, 0x5a5a5a5a);
                w.call(op, [held(name), of([1, 1, 1, 2, 3, 0, -1]),
                    pick(4) === 0 ? 0 : at('previous')]);
            }
            else
            {
                w.call(op, [held(name)]);
            }
            w.fold();
            w.foldWord('previous');
            w.call('GetLastError');
            w.fold();
        }
        w.exit();
    });
}

/** @param {Uint8Array} executable @param {string} what @param {Record<string, any>} [options] */
const bothPaths = async(executable, what, options = {})=>{
    const inGuest = await run(executable, CROSSED, options);
    const inHost = await run(executable, CROSSED, { ...options, ...IN_HOST });
    assert.equal(inGuest.code, inHost.code, `${what}: the answers differ`);
    return { inGuest, inHost };
};

/** The exit code of a program that folds these. @param {number[]} answers */
const folded = answers=>answers.reduce((sum, one)=>(Math.imul(sum, 31) + one) >>> 0, 0);

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`seeded programs over events, mutexes and semaphores answer alike at ${bits} bits`,
        { timeout: 300_000 }, async()=>{
            /** What each ended with: the fold of its answers, no two the same. */
            const codes = new Set();
            for (const seed of [1, 2, 3, 4, 5, 6])
            {
                const { inGuest, inHost } = await bothPaths(syncProgram(seed, 300, bits),
                    `seed ${seed}`);
                assert.ok(inGuest.calls * 2 < inHost.calls, `seed ${seed}: ${inGuest.calls} calls`
                    + ` crossed with the guest's answers, ${inHost.calls} without`);
                codes.add(inGuest.code);
            }
            assert.equal(codes.size, 6);
        });

    test(`a mutex is its owner's alone, whichever thread asks, at ${bits} bits`,
        { timeout: 60_000 }, async()=>{
            const SEEN = ['poll', 'release', 'error', 'taken', 'again', 'back', 'last'];
            const executable = widthProgram(bits, {
                imports: { 'KERNEL32.dll': ['CreateMutexA', 'CreateEventA', 'CreateThread',
                    'WaitForSingleObject', 'SetEvent', 'ReleaseMutex', 'GetLastError',
                    'ExitProcess'] },
                data: Object.fromEntries(['mutex', 'tried', 'free', 'thread', ...SEEN]
                    .map(name=>[name, 8])),
                routines: { other: { args: 1, body: w=>{
                    // The main thread's now: neither taken nor given back here.
                    w.call('WaitForSingleObject', [held('mutex'), 0]);
                    w.keep('poll');
                    w.call('ReleaseMutex', [held('mutex')]);
                    w.keep('release');
                    w.call('GetLastError');
                    w.keep('error');
                    w.call('SetEvent', [held('tried')]);
                    w.call('WaitForSingleObject', [held('free'), FOREVER]);
                    for (const [name, into] of [['WaitForSingleObject', 'taken'],
                        ['WaitForSingleObject', 'again'], ['ReleaseMutex', 'back'],
                        ['ReleaseMutex', 'last']])
                    {
                        w.call(name, name === 'ReleaseMutex' ? [held('mutex')]
                            : [held('mutex'), 0]);
                        w.keep(into);
                    }
                } } },
            }, w=>{
                w.call('CreateMutexA', [0, 0, 0]);
                w.keep('mutex');
                for (const event of ['tried', 'free'])
                {
                    w.call('CreateEventA', [0, 0, 0, 0]);
                    w.keep(event);
                }
                w.call('WaitForSingleObject', [held('mutex'), 0]);
                w.fold();
                w.call('CreateThread', [0, 0, at('other'), 0, 0, 0]);
                w.keep('thread');
                w.call('WaitForSingleObject', [held('tried'), FOREVER]);
                w.fold();
                w.call('ReleaseMutex', [held('mutex')]);
                w.fold();
                w.call('SetEvent', [held('free')]);
                w.call('WaitForSingleObject', [held('thread'), FOREVER]);
                w.fold();
                SEEN.forEach(name=>w.foldWord(name));
                w.call('WaitForSingleObject', [held('mutex'), 0]);
                w.fold();
                w.exit();
            });
            const expected = folded([0, 0, 1, 0, WAIT_TIMEOUT, 0, ERROR_NOT_OWNER, 0, 0, 1, 1, 0]);
            for (const cores of [1, 2])
            {
                const { inHost } = await bothPaths(executable, `${cores} executors`,
                    { cpu: { cores } });
                assert.equal(inHost.code, expected, `${cores} executors: as Windows answers`);
            }
        });

    test(`threads on three executors count under one mutex and hand each round over through a`
        + ` semaphore, none lost, at ${bits} bits`, { timeout: 120_000 }, async()=>{
        const THREADS = 3;
        const ROUNDS = 400;
        const each = Array.from({ length: THREADS }, (_, index)=>index);
        const executable = widthProgram(bits, {
            imports: { 'KERNEL32.dll': ['CreateMutexA', 'CreateEventA', 'CreateSemaphoreA',
                'CreateThread', 'WaitForSingleObject', 'SetEvent', 'ResetEvent', 'ReleaseMutex',
                'ReleaseSemaphore', 'ExitProcess'] },
            data: Object.fromEntries(['mutex', 'done', 'side', 'counter', 'waits',
                ...each.map(index=>`left${index}`)].map(name=>[name, 8])),
            routines: Object.fromEntries(each.map(index=>[`worker${index}`, { args: 1, body: w=>{
                w.label('round');
                w.call('WaitForSingleObject', [held('mutex'), FOREVER]);
                w.call('WaitForSingleObject', [held('mutex'), 0]);
                // Not locked: the mutex alone keeps two threads from losing one.
                w.add('counter', 1);
                w.call('ReleaseMutex', [held('mutex')]);
                w.call('ReleaseMutex', [held('mutex')]);
                w.call(index === 0 ? 'ResetEvent' : 'SetEvent', [held('side')]);
                w.call('WaitForSingleObject', [held('side'), 0]);
                w.call('ReleaseSemaphore', [held('done'), 1, 0]);
                w.add(`left${index}`, -1);
                w.jump('jnz', 'round');
            } }])),
        }, w=>{
            w.call('CreateMutexA', [0, 0, 0]);
            w.keep('mutex');
            w.call('CreateEventA', [0, 1, 0, 0]);
            w.keep('side');
            w.call('CreateSemaphoreA', [0, 0, THREADS * ROUNDS, 0]);
            w.keep('done');
            w.store('waits', 0, THREADS * ROUNDS);
            for (const index of each)
            {
                w.store(`left${index}`, 0, ROUNDS);
                w.call('CreateThread', [0, 0, at(`worker${index}`), 0, 0, 0]);
            }
            w.label('wait');
            w.call('WaitForSingleObject', [held('done'), FOREVER]);
            w.add('waits', -1);
            w.jump('jnz', 'wait');
            w.foldWord('counter');
            // Every release was waited for: none is left.
            w.call('WaitForSingleObject', [held('done'), 0]);
            w.fold();
            w.exit();
        });
        const { inGuest, inHost } = await bothPaths(executable, 'counted', { cpu: { cores: 3 } });
        assert.equal(inHost.code, folded([THREADS * ROUNDS, WAIT_TIMEOUT]));
        assert.ok(inGuest.calls < inHost.calls, `${inGuest.calls} calls crossed with the guest's`
            + ` answers, ${inHost.calls} without`);
    });
}

/**
 * How each kind of object is handed from one thread to another: the call that gives it, and what
 * the taker does once its wait has it, before it answers.
 *
 * @type {[string, Give, Give | null][]}
 * @typedef {[string, (string | number)[]]} Give  a call, and its object's name and numbers
 */
const HANDED = [
    ['an auto-reset event', ['SetEvent', ['auto']], null],
    ['a manual-reset event', ['SetEvent', ['manual']], ['ResetEvent', ['manual']]],
    ['a semaphore', ['ReleaseSemaphore', ['counted', 1, 0]], null],
    ['a mutex', ['ReleaseMutex', ['owned']], ['ReleaseMutex', ['owned']]],
];

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const [kind, give, after] of HANDED)
    {
        test(`${kind} changed on another executor is seen by a wait and by a poll, with what was`
            + ` written before it, at ${bits} bits`, { timeout: 120_000 }, async()=>{
            const ROUNDS = 300;
            for (const timeout of [FOREVER, 0])
            {
                let labels = 0;
                /** @param {any} w @param {string} name */
                const take = (w, name)=>{
                    const again = `take${labels++}`;
                    w.label(again);
                    w.call('WaitForSingleObject', [held(name), timeout]);
                    w.test();
                    w.jump('jnz', again);
                };
                /** @param {any} w @param {Give} what */
                const call = (w, [name, args])=>w.call(name,
                    args.map(arg=>(typeof arg === 'string' ? held(arg) : arg)));
                const object = /** @type {string} */ (give[1][0]);
                const executable = widthProgram(bits, {
                    imports: { 'KERNEL32.dll': ['CreateMutexA', 'CreateEventA',
                        'CreateSemaphoreA', 'CreateThread', 'WaitForSingleObject', 'SetEvent',
                        'ResetEvent', 'ReleaseMutex', 'ReleaseSemaphore', 'ExitProcess'] },
                    data: Object.fromEntries(['auto', 'manual', 'counted', 'owned', 'back', 'next',
                        'thread', 'value', 'mine', 'wrong', 'left', 'rounds']
                        .map(name=>[name, 8])),
                    routines: { taker: { args: 1, body: w=>{
                        w.store('left', 0, ROUNDS);
                        w.label('round');
                        take(w, object);
                        // Written with no lock before the object was given.
                        w.add('mine', 1);
                        w.compareWords('value', 'mine');
                        w.jump('jz', 'same');
                        w.add('wrong', 1);
                        w.label('same');
                        if (after)
                        {
                            call(w, after);
                        }
                        w.call('SetEvent', [held('back')]);
                        take(w, 'next');
                        w.add('left', -1);
                        w.jump('jnz', 'round');
                    } } },
                }, w=>{
                    for (const [name, manual] of /** @type {[string, number][]} */ ([['auto', 0],
                        ['manual', 1], ['back', 0], ['next', 0]]))
                    {
                        w.call('CreateEventA', [0, manual, 0, 0]);
                        w.keep(name);
                    }
                    w.call('CreateSemaphoreA', [0, 0, 1, 0]);
                    w.keep('counted');
                    w.call('CreateMutexA', [0, 1, 0]);
                    w.keep('owned');
                    w.call('CreateThread', [0, 0, at('taker'), 0, 0, 0]);
                    w.keep('thread');
                    w.store('rounds', 0, ROUNDS);
                    w.label('round');
                    w.add('value', 1);
                    call(w, give);
                    take(w, 'back');
                    if (object === 'owned')
                    {
                        take(w, object);
                    }
                    w.call('SetEvent', [held('next')]);
                    w.add('rounds', -1);
                    w.jump('jnz', 'round');
                    take(w, 'thread');
                    w.foldWord('mine');
                    w.foldWord('wrong');
                    // Given once and taken once: nothing is left of it.
                    w.call('WaitForSingleObject', [held(object), 0]);
                    w.fold();
                    w.exit();
                });
                const { inGuest, inHost } = await bothPaths(executable,
                    timeout === 0 ? 'polled' : 'waited', { cpu: { cores: 3 } });
                assert.equal(inHost.code, folded([ROUNDS, 0,
                    object === 'owned' ? 0 : WAIT_TIMEOUT]));
                assert.ok(inGuest.calls < inHost.calls, `${inGuest.calls} calls crossed with the`
                    + ` guest's answers, ${inHost.calls} without`);
            }
        });
    }
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`two threads spin on a sleep of zero for each other's word, in the guest while none waits`
        + ` to run, at ${bits} bits`, { timeout: 120_000 }, async()=>{
        const ROUNDS = 1000;
        /** Each waits for the other's count to pass its own, then adds to its own. */
        const program = (/** @type {string} */ sleep, /** @type {number[]} */ args)=>widthProgram(
            bits, {
                imports: { 'KERNEL32.dll': ['CreateThread', 'WaitForSingleObject', 'Sleep',
                    'SleepEx', 'ExitProcess'] },
                data: { ping: 8, pong: 8, thread: 8, left: 8 },
                routines: { other: { args: 1, body: w=>{
                    w.label('turn');
                    w.jump('jmp', 'look');
                    w.label('sleep');
                    w.call(sleep, args);
                    w.label('look');
                    w.compareWords('ping', 'pong');
                    w.jump('jz', 'sleep');
                    w.add('pong', 1);
                    w.compare('pong', 0, ROUNDS);
                    w.jump('jnz', 'turn');
                } } },
            }, w=>{
                w.call('CreateThread', [0, 0, at('other'), 0, 0, 0]);
                w.keep('thread');
                w.store('left', 0, ROUNDS);
                w.label('turn');
                w.add('ping', 1);
                w.jump('jmp', 'look');
                w.label('sleep');
                w.call(sleep, args);
                w.label('look');
                w.compareWords('ping', 'pong');
                w.jump('jnz', 'sleep');
                w.add('left', -1);
                w.jump('jnz', 'turn');
                w.call('WaitForSingleObject', [held('thread'), FOREVER]);
                w.foldWord('ping');
                w.foldWord('pong');
                w.exit();
            });
        const slept = /!Sleep(Ex)?$/;
        // An alertable sleep is always the host's: the path to compare with.
        const inHost = await run(program('SleepEx', [0, 1]), slept, { cpu: { cores: 1 } });
        assert.equal(inHost.code, folded([ROUNDS, ROUNDS]));
        assert.ok(inHost.calls >= ROUNDS, `${inHost.calls} crossed`);
        for (const [name, args] of /** @type {[string, number[]][]} */ ([['Sleep', [0]],
            ['SleepEx', [0, 0]]]))
        {
            const executable = program(name, args);
            const one = await run(executable, slept, { cpu: { cores: 1 } });
            assert.equal(one.code, inHost.code, `${name}, one executor`);
            assert.ok(one.calls >= ROUNDS - 1, `${name}: the other thread waits to run, and is`
                + ` given the turn by the host: ${one.calls}`);
            const three = await run(executable, slept, { cpu: { cores: 3 } });
            assert.equal(three.code, inHost.code, `${name}, three executors`);
            assert.ok(three.calls < ROUNDS / 10, `${name}: ${three.calls} crossed, none waiting`);
        }
    });

    test(`the pseudo-handles, GetVersion and MulDiv never cross and are what Windows answers at`
        + ` ${bits} bits`, { timeout: 60_000 }, async()=>{
        const executable = widthProgram(bits, {
            imports: { 'KERNEL32.dll': ['GetCurrentProcess', 'GetCurrentThread', 'GetVersion',
                'MulDiv', 'DuplicateHandle', 'WaitForSingleObject', 'ExitProcess'] },
            data: { process: 8, thread: 8, copy: 8, scaled: 8 },
        }, w=>{
            for (const [name, into] of [['GetCurrentProcess', 'process'],
                ['GetCurrentThread', 'thread']])
            {
                w.call(name);
                w.keep(into);
                w.foldWord(into);
                w.foldWord(into, 4);
            }
            // DuplicateHandle(process, thread, process, &copy, 0, FALSE, DUPLICATE_SAME_ACCESS)
            w.call('DuplicateHandle', [held('process'), held('thread'), held('process'),
                at('copy'), 0, 0, 2]);
            w.fold();
            w.call('WaitForSingleObject', [held('copy'), 0]);
            w.fold();
            w.call('MulDiv', [-7, 3, 2]);
            w.keep('scaled');
            w.foldWord('scaled');
            w.call('GetVersion');
            w.fold();
            w.exit();
        });
        const windows = { major: 5, minor: 1, build: 2600 };
        const high = bits === 64 ? 0xffffffff : 0;
        const { code, calls } = await run(executable,
            /!(GetCurrentProcess|GetCurrentThread|GetVersion|MulDiv)$/, { windows: 'winxp' });
        assert.equal(calls, 0);
        assert.equal(code, folded([-1, high, -2, high, 1, WAIT_TIMEOUT, -11,
            windows.major | windows.minor << 8 | windows.build << 16]));
    });
}
