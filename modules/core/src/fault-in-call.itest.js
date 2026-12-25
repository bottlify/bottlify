/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A fault is its own thread's while the host answers a call of another's: a thread stopped and
 * its context read, as a garbage collector does, waits for the other executor inside the call,
 * and takes what that one raised meanwhile. The handler runs on the thread that faulted.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { at, held, u32, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const PAGE = 4096;
const [NOACCESS, READWRITE, COMMIT] = [1, 4, 0x3000];
const CONTINUE_EXECUTION = -1;
const CREATE_SUSPENDED = 4;
/** GetCurrentThread's answer. */
const THIS_THREAD = -2;
/** The page closed and opened, and where a context is read to. */
const AREA = 0x20000000, CONTEXT = 0x20010000;
const LAPS = 1000;

for (const bits of /** @type {const} */ ([32, 64]))
{
    const executable = widthProgram(bits, {
        imports: { 'KERNEL32.dll': ['AddVectoredExceptionHandler', 'CreateThread', 'ExitProcess',
            'GetCurrentThreadId', 'GetThreadContext', 'ResumeThread', 'SetThreadAffinityMask',
            'Sleep', 'SuspendThread', 'VirtualAlloc', 'VirtualProtect'] },
        data: Object.fromEntries(['thread', 'id', 'who', 'old', 'before', 'laps', 'heard',
            'wrong', 'done', 'rounds', 'stops'].map(name=>[name, 8])),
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
            faults: { args: 1, body: w=>{
                w.call('GetCurrentThreadId');
                w.keep('id');
                w.label('again');
                w.call('VirtualProtect', [AREA, PAGE, NOACCESS, at('old')]);
                // Some work of its own, so that it is stopped in it and faults meanwhile.
                w.store('rounds', 0, 400);
                w.label('works');
                w.add('rounds', -1);
                w.jump('jnz', 'works');
                // mov eax, [AREA]
                w.put(...w.long ? [0x8b, 0x04, 0x25] : [0xa1], 0, 0, 0, AREA >>> 24);
                w.add('laps', 1);
                w.compare('laps', 0, LAPS);
                w.jump('jnz', 'again');
                w.store('done', 0, 1);
                w.label('stays');
                w.call('Sleep', [1]);
                w.jump('jmp', 'stays');
            } },
        },
    }, w=>{
        w.call('AddVectoredExceptionHandler', [1, at('opens')]);
        w.call('VirtualAlloc', [AREA, PAGE, COMMIT, READWRITE]);
        w.call('VirtualAlloc', [CONTEXT, PAGE, COMMIT, READWRITE]);
        // CONTEXT.ContextFlags: CONTEXT_CONTROL and CONTEXT_INTEGER
        w.put(0xc7, ...w.long ? [0x04, 0x25] : [0x05], ...u32(CONTEXT + (w.long ? 0x30 : 0)),
            ...u32(w.long ? 0x100003 : 0x10003));
        w.call('SetThreadAffinityMask', [THIS_THREAD, 2]);
        w.call('CreateThread', [0, 0, at('faults'), 0, CREATE_SUSPENDED, at('id')]);
        w.keep('thread');
        w.call('SetThreadAffinityMask', [held('thread'), 1]);
        w.call('ResumeThread', [held('thread')]);
        w.label('stop');
        w.call('SuspendThread', [held('thread')]);
        w.call('GetThreadContext', [held('thread'), CONTEXT]);
        w.call('ResumeThread', [held('thread')]);
        w.add('stops', 1);
        w.compare('done', 0, 0);
        w.jump('jz', 'stop');
        w.foldWord('wrong');
        w.exit();
    });
    for (const cores of [1, 2])
    {
        test(`a handler runs on the thread that faulted, others stopping it: ${bits} bits, ${cores}`
            + ' executors', { timeout: 60_000 }, async t=>{
            const app = await createApp({ executable, cpu: { cores, eager: true },
                exitNotice: false });
            t.after(()=>app.dispose());
            assert.equal(await app.run({ timeoutMs: 40_000 }), 0, 'times on another thread');
        });
    }
}
