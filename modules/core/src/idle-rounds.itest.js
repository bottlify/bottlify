/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run loop's empty rounds of a program with a timer overdue. A window timer whose thread
 * reads no messages, as while it loads, is waited for by nobody: taken for the machine's
 * deadline, every wait is over before it begins, some hundred rounds of the loop a sleep. One
 * somebody does read the messages for comes at once, whenever they begin to.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';
import { call, u32 } from '../../../tools/fixtures/gl-program.mjs';

const SLEEPS = 40;
const WM_TIMER = 0x113;
/** `iat` and `at` as `buildExe` hands them. @typedef {(name: string) => number} Where */
/** @typedef {{ iat: Where, at: Where }} Places */

/** `count` times over. @param {number} count @param {number[]} round */
const times = (count, round)=>[0xbb, ...u32(count), ...round, 0x4b, // mov ebx, count; dec ebx
    0x0f, 0x85, ...u32(-(round.length + 7))];
/** @param {Places} places @param {number} ms */
const setTimer = ({ iat }, ms)=>call(iat, 'SetTimer', [0, 0, ms, 0]);
/** @param {Places} places @param {number} ms */
const sleep = ({ iat }, ms)=>call(iat, 'Sleep', [ms]);
/** `call` of a function that takes the dword at `address`. @param {Places} places
 * @param {string} name @param {number} address */
const withWord = ({ iat }, name, address)=>[0xff, 0x35, ...u32(address), ...call(iat, name)];

/**
 * Runs a program of `body`, which ends with the exit code it leaves in `answer`.
 *
 * @param {(places: Places) => number[]} body
 * @returns {Promise<{ code: number, rounds: Record<string, number> }>}
 */
async function ran(body){
    const executable = buildExe({
        imports: {
            'USER32.dll': ['SetTimer', 'GetMessageA', 'PeekMessageA',
                'MsgWaitForMultipleObjects'],
            'KERNEL32.dll': ['Sleep', 'ExitProcess', 'CreateThread', 'QueryPerformanceCounter',
                'CreateWaitableTimerA', 'SetWaitableTimer'],
            'WINMM.dll': ['timeSetEvent'],
        },
        data: { msg: new Array(28).fill(0), answer: u32(0), before: new Array(8).fill(0),
            after: new Array(8).fill(0), handle: u32(0),
            // A second ago, in a hundred nanoseconds before now.
            due: [...u32(-10_000), ...u32(-1)] },
        codeSize: 0x400,
        code: places=>[...body(places),
            ...withWord(places, 'ExitProcess', places.at('answer'))],
    });
    const app = await createApp({ executable, imagePath: 'C:\\sleeper.exe' });
    const code = await app.run({ maxTurns: 100_000 });
    const { idleRounds } = app.debug.tables().find((/** @type {any} */ one)=>
        one.name === 'app').metrics;
    app.dispose();
    return { code, rounds: idleRounds };
}

/** Whether the waits of `SLEEPS` sleeps were waits. @param {{ rounds: Record<string, number> }} of */
const waited = ({ rounds })=>assert.ok((rounds.due ?? 0) < SLEEPS * 3, JSON.stringify(rounds));

const sleeps = (/** @type {Places} */ places)=>times(SLEEPS, sleep(places, 5));

test('a window timer nobody reads the messages for does not end the machine\'s waits', async()=>{
    waited(await ran(sleeps));
    waited(await ran(places=>[...setTimer(places, 1), ...sleeps(places)]));
});

test('nor does it where another thread waits for messages of its own', async()=>{
    waited(await ran(places=>{
        const { iat, at } = places;
        const reader = [...call(iat, 'GetMessageA', [at('msg'), 0, 0, 0]), 0xc2, 4, 0];
        const thread = [0x6a, 0, 0x6a, 0, 0x6a, 0, // no id, no flags, no parameter
            0x8d, 0x86, ...u32(0), 0x50, 0x6a, 0, 0x6a, 0, ...call(iat, 'CreateThread')];
        // esi: where the reader begins, past the jump over it.
        const begin = [0xe8, ...u32(0), 0x5e, 0x83, 0xc6, 9, 0xe9, ...u32(reader.length)];
        return [...begin, ...reader, ...thread, ...setTimer(places, 1), ...sleeps(places)];
    }));
});

test('nor do a multimedia timer and a waitable one, each past its time again and again',
    async()=>{
        const told = await ran(places=>{
            // Periodic, its callback counting: `inc [answer]; ret 20`.
            const callback = [0xff, 0x05, ...u32(places.at('answer')), 0xc2, 20, 0];
            return [0xeb, callback.length, ...callback,
                0xe8, ...u32(0), 0x58, 0x83, 0xe8, callback.length + 5, // eax: the callback
                0x89, 0xc6, 0x6a, 1, 0x6a, 0, 0x56, 0x6a, 0, 0x6a, 1,
                ...call(places.iat, 'timeSetEvent'), ...sleeps(places)];
        });
        waited(told);
        assert.ok(told.code > SLEEPS, `told ${told.code} times`);
        waited(await ran(places=>[...call(places.iat, 'CreateWaitableTimerA', [0, 0, 0]),
            0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 1, 0x68, ...u32(places.at('due')), 0x50,
            ...call(places.iat, 'SetWaitableTimer'), ...sleeps(places)]));
    });

/** What `read` took, in nanoseconds by the performance counter, and -1 where it got no WM_TIMER.
 * @param {(places: Places) => number[]} read */
const tookOf = read=>ran(places=>{
    const { iat, at } = places;
    const none = [0xc7, 0x05, ...u32(at('answer')), ...u32(-1)];
    return [...setTimer(places, 1), ...sleep(places, 40),
        ...call(iat, 'QueryPerformanceCounter', [at('before')]), ...read(places),
        ...call(iat, 'QueryPerformanceCounter', [at('after')]),
        0xa1, ...u32(at('after')), 0x2b, 0x05, ...u32(at('before')), 0xa3, ...u32(at('answer')),
        0x81, 0x3d, ...u32(at('msg') + 4), ...u32(WM_TIMER), 0x74, none.length, ...none];
});

test('a thread that comes to read its messages has the timer overdue at once', async()=>{
    const peek = (/** @type {Places} */ { iat, at })=>
        call(iat, 'PeekMessageA', [at('msg'), 0, 0, 0, 1]);
    /** @type {Record<string, (places: Places) => number[]>} */
    const ways = {
        GetMessage: ({ iat, at })=>call(iat, 'GetMessageA', [at('msg'), 0, 0, 0]),
        MsgWaitForMultipleObjects: places=>[
            ...call(places.iat, 'MsgWaitForMultipleObjects', [0, 0, 0, 1000, 0xff]),
            ...peek(places)],
        PeekMessage: peek,
    };
    for (const [name, read] of Object.entries(ways))
    {
        // The best of a few: another process may have the processor for a while.
        const took = [];
        for (let n = 0; n < 5; n++)
        {
            const { code } = await tookOf(read);
            assert.notEqual(code >>> 0, 0xffffffff, `${name}: no WM_TIMER`);
            took.push(code / 1_000_000);
        }
        // An idle machine's look is 4 ms: a wait for one would show in every run.
        assert.ok(Math.min(...took) < 2, `${name}: ${took.map(ms=>ms.toFixed(2)).join(', ')} ms`);
    }
});

test('a loop of PeekMessage and Sleep has its timers, and its sleeps are sleeps', async()=>{
    const of = await ran(places=>[...setTimer(places, 1), ...times(SLEEPS, [
        ...sleep(places, 5),
        ...call(places.iat, 'PeekMessageA', [places.at('msg'), 0, 0, 0, 1]),
        0x01, 0x05, ...u32(places.at('answer'))])]); // add [answer], eax
    waited(of);
    // SetTimer's least period is 10 ms, two sleeps.
    assert.ok(of.code >= SLEEPS / 2 - 2, `${of.code} timers in ${SLEEPS} sleeps`);
});
