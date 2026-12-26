/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A call that parks its thread answers that thread: threads that contend for
 * one critical section, on several executors, while another suspends and
 * resumes them, each come back from every EnterCriticalSection and
 * LeaveCriticalSection with their own stack pointer and their own identity -
 * never with the registers of another thread's call. And a thread suspended and
 * resumed again and again while it is ready gets its turns: a quantum counted in
 * instructions ending at the same place of the suspending loop each time left it
 * suspended at every choice, for good.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launched, tablesOfLaunched } from '../../../tools/fixtures/launched.mjs';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value @returns {number[]} */
const u32 = value=>[
    value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff,
];

/** An executor for each thread ready with none free: these tests need them open, not by need.
 * @param {number} cores */
const atOnce = cores=>({ cores, eager: false, executorNeed: { openAfter: 0 } });
const WORKER_OFFSET = 0x200;
/** Rounds of each worker: fewer where each suspends itself or sleeps, a turn of the clock a round. */
const ROUNDS = 3000;
const SLOW_ROUNDS = 300;
const WORKERS = ['first', 'second', 'third'];
/** The exit codes: all well, a count lost, and a thread back with registers not its own. */
const WELL = 7;
const LOST = 9;
const MIXED = 99;

/**
 * Three workers take one section `rounds` times each, counting inside it; the
 * main thread suspends and resumes each of them meanwhile, then waits for them.
 * A worker keeps its stack pointer in esi and its thread id in ebp (both kept
 * across a call) and checks both after every call.
 *
 * @param {'none' | 'other' | 'self'} suspends  none; the main thread suspends and resumes each
 *     worker; or each worker suspends itself after every round, the main thread resuming them
 * @param {boolean} sleeps  whether a worker sleeps a millisecond after each round
 */
function program(suspends, sleeps){
    const rounds = suspends === 'self' || sleeps ? SLOW_ROUNDS : ROUNDS;
    return buildExe({
        imports: { 'KERNEL32.dll': ['CreateThread', 'WaitForSingleObject', 'ExitProcess',
            'InitializeCriticalSection', 'EnterCriticalSection', 'LeaveCriticalSection',
            'SuspendThread', 'ResumeThread', 'Sleep'] },
        codeSize: WORKER_OFFSET + 0x100,
        data: { section: new Array(24).fill(0), count: [0, 0, 0, 0],
            ...Object.fromEntries(WORKERS.map(slot=>[slot, [0, 0, 0, 0]])) },
        code: ({ iat, at, code })=>{
            /** @param {string} name */
            const call = name=>[0xff, 0x15, ...u32(iat(name))];
            /** push dword [slot]; call name @param {string} slot @param {string} name */
            const onSlot = (slot, name)=>[0xff, 0x35, ...u32(at(slot)), ...call(name)];
            /** push section; call name @param {string} name */
            const onSection = name=>[0x68, ...u32(at('section')), ...call(name)];
            const start = (/** @type {string} */ slot)=>[
                0x6a, 0x00, 0x6a, 0x00, 0x6a, 0x00, 0x68, ...u32(code(WORKER_OFFSET)),
                0x6a, 0x00, 0x6a, 0x00, ...call('CreateThread'), 0xa3, ...u32(at(slot)),
            ];
            const round = suspends === 'other' ? WORKERS.flatMap(slot=>[
                ...onSlot(slot, 'SuspendThread'), ...onSlot(slot, 'ResumeThread')])
                : suspends === 'self' ? WORKERS.flatMap(slot=>onSlot(slot, 'ResumeThread'))
                    : [0x90];
            const tail = [
                ...WORKERS.flatMap(slot=>[0x6a, 0xff, ...onSlot(slot, 'WaitForSingleObject')]),
                0x81, 0x3d, ...u32(at('count')), ...u32(rounds * WORKERS.length), // cmp [count], n
                0x74, 0x08, //                                                   je well
                0x6a, LOST, ...call('ExitProcess'),
                0x6a, WELL, ...call('ExitProcess'),
            ];
            const main = [
                ...onSection('InitializeCriticalSection'),
                ...WORKERS.flatMap(start),
                // Rounds of the main thread's until the workers' are all counted.
                ...round,
                0x81, 0x3d, ...u32(at('count')), ...u32(rounds * WORKERS.length), // cmp [count], n
                0x0f, 0x82, ...u32(-(round.length + 10 + 6)), //                 jb round
                ...tail,
            ];
            // Each check: cmp esi, esp; jne mixed; mov eax, fs:[0x24]; cmp eax, ebp; jne mixed.
            /** @param {number} from  where the check starts, from the routine's start */
            const check = from=>{
                const mixedAt = WORKER_BODY - from;
                return [0x39, 0xe6, 0x0f, 0x85, ...u32(mixedAt - 8),
                    0x64, 0xa1, 0x24, 0, 0, 0, 0x39, 0xe8, 0x0f, 0x85, ...u32(mixedAt - 22)];
            };
            const head = [
                0x64, 0x8b, 0x2d, 0x24, 0, 0, 0, //                              mov ebp, fs:[0x24]
                0xbf, ...u32(rounds), //                                         mov edi, rounds
            ];
            const loop = head.length;
            const body = [0x89, 0xe6, ...onSection('EnterCriticalSection')]; // mov esi, esp
            body.push(...check(loop + body.length));
            body.push(0xff, 0x05, ...u32(at('count'))); //                       inc dword [count]
            body.push(0xb8, 0xc8, 0, 0, 0, 0x48, 0x75, 0xfd); //                 spin 200
            body.push(...onSection('LeaveCriticalSection'));
            body.push(...check(loop + body.length));
            if (suspends === 'self')
            {
                // Not after its last round, when nobody would resume it.
                body.push(0x83, 0xff, 0x01, 0x74, 8 + 22); //                    cmp edi, 1; je over
                body.push(0x6a, 0xfe, ...call('SuspendThread')); //             SuspendThread(-2)
                body.push(...check(loop + body.length));
            }
            if (sleeps)
            {
                body.push(0x6a, 0x01, ...call('Sleep')); //                     Sleep(1)
                body.push(...check(loop + body.length));
            }
            body.push(0x4f, 0x0f, 0x85, ...u32(-(body.length + 1 + 6))); //      dec edi; jnz loop
            body.push(0x31, 0xc0, 0xc2, 0x04, 0x00); //                          xor eax, eax; ret 4
            const worker = [...head, ...body];
            if (worker.length > WORKER_BODY)
            {
                throw new Error(`the worker is ${worker.length} bytes, past ${WORKER_BODY}`);
            }
            worker.push(...new Array(WORKER_BODY - worker.length).fill(0x90));
            worker.push(0x6a, MIXED, ...call('ExitProcess'));
            if (main.length > WORKER_OFFSET)
            {
                throw new Error(`the program's main is ${main.length} bytes`);
            }
            return [...main, ...new Array(WORKER_OFFSET - main.length).fill(0x90), ...worker];
        },
    });
}
/** Where a worker's exit with `MIXED` starts, from its routine's start. */
const WORKER_BODY = 200;

for (const cores of [1, 2, 4])
{
    for (const [suspends, sleeps, inWorker] of /** @type {const} */ ([['none', false, false],
        ['other', false, false], ['self', false, false], ['none', true, false],
        ['self', true, true], ['other', true, true]]))
    {
        test(`threads parked in a critical section come back as themselves: ${cores} executor(s),`
            + ` suspended: ${suspends}${sleeps ? ', sleeping' : ''}`
            + `${inWorker ? ', the process in a worker' : ''}`, async()=>{
            // Where a suspending loop may lock in step with the quantum, on one
            // executor, it does so in about half the runs: three of them.
            for (let run = 0; run < (suspends === 'other' && cores === 1 ? 3 : 1); run++)
            {
                const own = { executable: program(suspends, sleeps), cpu: atOnce(cores) };
                const app = await createApp(inWorker ? launched(own) : own);
                await runsWell(app, inWorker ? tablesOfLaunched(app) : null);
            }
        });
    }
}

/**
 * Runs the program to its end: every round counted, no thread back with registers
 * not its own, no call parked with another's.
 *
 * @param {any} app @param {((name: string, whole?: boolean) => any) | null} [launchedTables]
 */
async function runsWell(app, launchedTables = null){
    try
    {
        const code = (await app.run({ timeoutMs: 60_000 })) >>> 0;
        assert.notEqual(code, MIXED, 'a thread came back with registers not its own');
        assert.equal(code, WELL, 'every round counted');
        // The launched program's as it ended, its lists by their length: what was last asked for
        // while it ran would not say of a call parked wrong after it.
        const parked = launchedTables ? launchedTables('kernel')?.mixedParks
            : (await app.diagnostics()).find((/** @type {any} */ table)=>
                table.name === 'kernel')?.metrics.mixedParks.length;
        assert.equal(parked, 0, 'calls parked with another thread\'s registers');
    }
    finally
    {
        await app.dispose();
    }
}

/** CONTEXT_i386 | CONTEXT_INTEGER: the general registers but esp and ebp. */
const CONTEXT_INTEGER = 0x10002;
/** Where CONTEXT_i386 keeps esi. */
const CONTEXT_ESI = 0xa0;

for (const cores of [1, 2])
{
    test(`another thread reads the registers of a thread it suspended, not its own: ${cores}`
        + ` executor(s)`, async()=>{
        // The main thread spins with esi set; a worker suspends it, reads its context
        // and resumes it, again and again. On two executors the worker's calls are
        // answered on the process's executor, the main thread's registers there.
        const executable = buildExe({
            imports: { 'KERNEL32.dll': ['CreateThread', 'ExitProcess', 'GetCurrentThreadId',
                'OpenThread', 'SuspendThread', 'ResumeThread', 'GetThreadContext'] },
            codeSize: WORKER_OFFSET + 0x100,
            data: { main: [0, 0, 0, 0], handle: [0, 0, 0, 0],
                context: [...u32(CONTEXT_INTEGER), ...new Array(0x2c8).fill(0)] },
            code: ({ iat, at, code })=>{
                /** @param {string} name */
                const call = name=>[0xff, 0x15, ...u32(iat(name))];
                const main = [
                    ...call('GetCurrentThreadId'), 0xa3, ...u32(at('main')), // main = id
                    0xbe, ...u32(0x11111111), //                                mov esi, 0x11111111
                    0x6a, 0x00, 0x6a, 0x00, 0x6a, 0x00, 0x68, ...u32(code(WORKER_OFFSET)),
                    0x6a, 0x00, 0x6a, 0x00, ...call('CreateThread'),
                    0xeb, 0xfe, //                                              L: jmp L
                ];
                const onHandle = (/** @type {string} */ name)=>[0xff, 0x35, ...u32(at('handle')),
                    ...call(name)];
                const head = [
                    0xff, 0x35, ...u32(at('main')), 0x6a, 0x00, 0x68, ...u32(0x1fffff),
                    ...call('OpenThread'), 0xa3, ...u32(at('handle')), // OpenThread(all, 0, main)
                    0xbb, ...u32(300), //                                       mov ebx, 300
                ];
                const round = [
                    ...onHandle('SuspendThread'),
                    0x68, ...u32(at('context')), ...onHandle('GetThreadContext'),
                    0x81, 0x3d, ...u32(at('context') + CONTEXT_ESI), ...u32(0x11111111),
                ];
                const rest = [...onHandle('ResumeThread'), 0x4b]; // ResumeThread; dec ebx
                const bad = [0x6a, MIXED, ...call('ExitProcess')];
                const well = [0x6a, WELL, ...call('ExitProcess')];
                const worker = [...head, ...round,
                    0x0f, 0x85, ...u32(rest.length + 6 + well.length), //       jne bad
                    ...rest,
                    0x0f, 0x85, ...u32(-(round.length + 6 + rest.length + 6)), // jnz round
                    ...well, ...bad];
                return [...main, ...new Array(WORKER_OFFSET - main.length).fill(0x90), ...worker];
            },
        });
        const app = await createApp({ executable, cpu: atOnce(cores) });
        try
        {
            const code = (await app.run({ timeoutMs: 60_000 })) >>> 0;
            assert.notEqual(code, MIXED, 'the context read was another thread\'s');
            assert.equal(code, WELL);
        }
        finally
        {
            await app.dispose();
        }
    });
}
