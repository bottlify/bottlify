/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the engine answers a thread outside a call is that thread's, though another's call is in
 * progress: one thread stops a second and reads its context, as a garbage collector does, and the
 * call waits for the other executor and takes what that one raised meanwhile. A handler runs on
 * the thread that faulted, a stack grows in its own thread's block, and a thread that ends while
 * it is waited for has no context to read.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { at, held, u32, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const PAGE = 4096;
const [NOACCESS, READWRITE, GUARDED, COMMIT] = [1, 4, 0x104, 0x3000];
const CONTINUE_EXECUTION = -1;
const CREATE_SUSPENDED = 4;
/** GetCurrentThread's answer. */
const THIS_THREAD = -2;
/** The page closed and opened, and where a context is read to. */
const AREA = 0x20000000, CONTEXT = 0x20010000;
const LAPS = 1000;
/** Pages a stack grows by, of the 1 MB it has. */
const GROWS = 150;

/** @typedef {import('../../../tools/fixtures/width-program.mjs').Writer} Writer */

/** Some work of its own, so that a thread is stopped in it and faults meanwhile.
 * @param {Writer} w @param {number} rounds */
const works = (w, rounds)=>{
    w.store('rounds', 0, rounds);
    w.label('works');
    w.add('rounds', -1);
    w.jump('jnz', 'works');
};

/** A page closed so and read, and opened by the handler. @param {number} protection */
const reads = protection=>(/** @type {Writer} */ w)=>{
    w.label('again');
    w.call('VirtualProtect', [AREA, PAGE, protection, at('old')]);
    works(w, 400);
    // mov eax, [AREA]
    w.put(...w.long ? [0x8b, 0x04, 0x25] : [0xa1], ...u32(AREA));
    w.add('laps', 1);
    w.compare('laps', 0, LAPS);
    w.jump('jnz', 'again');
};

/** What the stopped thread does, and how many faults of it the program's handler hears.
 * @type {Record<string, { body: (w: Writer) => void, heard: number, ends?: boolean,
 *     sets?: boolean }>} `sets`: its context is set and not read */
const CASES = {
    'a closed page': { body: reads(NOACCESS), heard: LAPS },
    'a guard page': { body: reads(GUARDED), heard: LAPS },
    'a stack that grows': { heard: 0, body: w=>{
        const { long } = w;
        w.label('again');
        works(w, 4000);
        // sub esp, PAGE; test [esp], eax; mov eax, StackLimit; cmp esp, eax; setb al;
        // movzx eax, al
        w.put(...long ? [0x48] : [], 0x81, 0xec, ...u32(PAGE), 0x85, 0x04, 0x24,
            ...long ? [0x65, 0x48, 0x8b, 0x04, 0x25, ...u32(0x10)] : [0x64, 0xa1, ...u32(8)],
            ...long ? [0x48] : [], 0x39, 0xc4, 0x0f, 0x92, 0xc0, 0x0f, 0xb6, 0xc0);
        w.test();
        w.jump('jz', 'own');
        w.add('wrong', 1);
        w.label('own');
        w.add('laps', 1);
        w.compare('laps', 0, GROWS);
        w.jump('jnz', 'again');
        w.put(...long ? [0x48] : [], 0x81, 0xc4, ...u32(PAGE * GROWS));
    } },
    'its end': { heard: 0, ends: true, body: w=>works(w, 200) },
    'its end as its context is set': { heard: 0, ends: true, sets: true,
        body: w=>works(w, 200) },
};
/** How many threads are ended so, one after another. */
const ENDED = 15;

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const [what, { body, heard, ends = false, sets = false }] of Object.entries(CASES))
    {
        const executable = widthProgram(bits, {
            imports: { 'KERNEL32.dll': ['AddVectoredExceptionHandler', 'CloseHandle',
                'CreateThread', 'ExitProcess', 'GetCurrentThreadId', 'GetThreadContext',
                'ResumeThread', 'SetThreadAffinityMask', 'SetThreadContext', 'Sleep',
                'SuspendThread',
                'VirtualAlloc', 'VirtualProtect', 'WaitForSingleObject'] },
            data: Object.fromEntries(['thread', 'id', 'who', 'old', 'before', 'laps', 'heard',
                'wrong', 'done', 'rounds', 'made', 'answered'].map(name=>[name, 8])),
            routines: {
                opens: { args: 1, answers: CONTINUE_EXECUTION, body: w=>{
                    w.add('heard', 1);
                    w.call('GetCurrentThreadId');
                    w.keep('who');
                    w.compareWords('who', 'id');
                    w.jump('jz', 'own');
                    w.add('wrong', 1);
                    w.label('own');
                    w.call('VirtualProtect', [AREA, PAGE, READWRITE, at('before')]);
                } },
                stopped: { args: 1, body: w=>{
                    body(w);
                    w.store('done', 0, 1);
                    if (!ends)
                    {
                        w.label('stays');
                        w.call('Sleep', [1]);
                        w.jump('jmp', 'stays');
                    }
                } },
            },
        }, w=>{
            w.call('AddVectoredExceptionHandler', [1, at('opens')]);
            w.call('VirtualAlloc', [AREA, PAGE, COMMIT, READWRITE]);
            w.call('VirtualAlloc', [CONTEXT, PAGE, COMMIT, READWRITE]);
            // CONTEXT.ContextFlags: CONTEXT_CONTROL and CONTEXT_INTEGER; to set, CONTEXT_SEGMENTS
            // alone, which a flat thread that goes on never feels. The debug registers alone are
            // set with no wait.
            w.put(0xc7, ...w.long ? [0x04, 0x25] : [0x05],
                ...u32(CONTEXT + (w.long ? 0x30 : 0)),
                ...u32((w.long ? 0x100000 : 0x10000) + (sets ? 4 : 3)));
            // The one asking on another executor than the process's own.
            w.call('SetThreadAffinityMask', [THIS_THREAD, 2]);
            w.label('next');
            w.store('done', 0, 0);
            w.call('CreateThread', [0, 0, at('stopped'), 0, CREATE_SUSPENDED, at('id')]);
            w.keep('thread');
            w.call('SetThreadAffinityMask', [held('thread'), 1]);
            w.call('ResumeThread', [held('thread')]);
            w.label('stop');
            w.call('SuspendThread', [held('thread')]);
            w.call(sets ? 'SetThreadContext' : 'GetThreadContext', [held('thread'), CONTEXT]);
            w.keep('answered');
            // Ended, it has none, whatever was answered: stopped, it ends no more meanwhile.
            w.call('WaitForSingleObject', [held('thread'), 0]);
            w.test();
            w.jump('jnz', 'lives');
            w.compare('answered', 0, 0);
            w.jump('jz', 'lives');
            w.add('wrong', 1);
            w.label('lives');
            w.call('ResumeThread', [held('thread')]);
            w.compare('done', 0, 0);
            w.jump('jz', 'stop');
            w.call('CloseHandle', [held('thread')]);
            w.add('made', 1);
            w.compare('made', 0, ends ? ENDED : 1);
            w.jump('jnz', 'next');
            w.foldWord('wrong');
            w.foldWord('heard');
            w.exit();
        });
        for (const cores of [1, 2])
        {
            test(`${what} of a thread met inside another's call is its own: ${bits} bits, ${cores}`
                + ' executors', { timeout: 60_000 }, async t=>{
                const app = await createApp({ executable, cpu: { cores, eager: true },
                    exitNotice: false });
                t.after(()=>app.dispose());
                // How often a thing was another thread's, times 31, and the faults heard.
                assert.equal(await app.run({ timeoutMs: 40_000 }), heard);
            });
        }
    }
}
