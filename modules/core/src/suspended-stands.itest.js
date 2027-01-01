/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread another one suspended stands once SuspendThread has answered: what it was writing stays
 * as it is, as on Windows, where a processor stops a thread in microseconds. A collector that
 * stops every thread so and then looks through the program's memory has it change under it
 * otherwise, and frees what is in use.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { at, held, u32, widthProgram } from '../../../tools/fixtures/width-program.mjs';

/** @typedef {import('../../../tools/fixtures/width-program.mjs').Writer} Writer */

const RIGHT = 0x77;
const MOVED = 0x100;
const ROUNDS = 300;

/** @param {32 | 64} bits */
const program = bits=>widthProgram(bits, {
    imports: { 'KERNEL32.dll': ['CreateThread', 'SuspendThread', 'ResumeThread', 'Sleep',
        'ExitProcess'] },
    data: { thread: 8, count: 8, was: 8, rounds: 8 },
    routines: { counts: { args: 1, body: w=>{
        w.label('again');
        w.add('count', 1);
        w.jump('jmp', 'again');
    } } },
}, w=>{
    w.store('rounds', 0, ROUNDS);
    w.call('CreateThread', [0, 0, at('counts'), 0, 0, 0]);
    w.keep('thread');
    w.label('round');
    w.call('Sleep', [0]);
    w.call('SuspendThread', [held('thread')]);
    w.copy('count', 0, 'was');
    // Some tens of microseconds of its own, as a collector's first look takes.
    w.put(0xb9, ...u32(20_000)); //                      mov ecx, 20000
    w.label('looks');
    w.put(0x83, 0xe9, 1); //                             sub ecx, 1
    w.jump('jnz', 'looks');
    w.compareWords('count', 'was');
    w.jump('jnz', 'moved');
    w.call('ResumeThread', [held('thread')]);
    w.add('rounds', -1);
    w.jump('jnz', 'round');
    w.call('ExitProcess', [RIGHT]);
    w.label('moved');
    w.call('ExitProcess', [MOVED]);
});

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const cores of [1, 2, 3])
    {
        test(`a suspended thread writes nothing more, ${bits} bits, executors: ${cores}`,
            { timeout: 60_000 }, async()=>{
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

const FAILED = 0xffffffff;
const TIMED_OUT = 258;
const [NO_COUNT, STANDS, WAITED] = [0x200, 0x300, 0x400];

/**
 * Threads made and stopped as they end: one SuspendThread says it stopped is there and stopped,
 * and is let go of once; one it refuses has ended.
 *
 * @param {32 | 64} bits
 */
const ending = bits=>widthProgram(bits, {
    imports: { 'KERNEL32.dll': ['CreateThread', 'SuspendThread', 'ResumeThread', 'Sleep',
        'WaitForSingleObject', 'CloseHandle', 'ExitProcess'] },
    data: { thread: 8, rounds: 8, count: 8 },
    routines: { ends: { args: 1, body: w=>{
        w.add('count', 1);
    } } },
}, w=>{
    w.store('rounds', 0, 400);
    w.label('round');
    w.call('CreateThread', [0, 0, at('ends'), 0, 0, 0]);
    w.keep('thread');
    w.put(0xb9, ...u32(3000)); //                        mov ecx, 3000
    w.label('looks');
    w.put(0x83, 0xe9, 1); //                             sub ecx, 1
    w.jump('jnz', 'looks');
    w.call('SuspendThread', [held('thread')]);
    w.put(0x3d, ...u32(FAILED)); //                      cmp eax, -1
    w.jump('jz', 'ended');
    w.call('WaitForSingleObject', [held('thread'), 0]);
    w.put(0x3d, ...u32(TIMED_OUT)); //                   cmp eax, WAIT_TIMEOUT
    w.jump('jnz', 'stands');
    w.call('ResumeThread', [held('thread')]);
    w.put(0x3d, ...u32(1)); //                           cmp eax, 1
    w.jump('jnz', 'no count');
    w.label('ended');
    w.call('WaitForSingleObject', [held('thread'), 20_000]);
    w.test();
    w.jump('jnz', 'waited');
    w.call('CloseHandle', [held('thread')]);
    w.add('rounds', -1);
    w.jump('jnz', 'round');
    w.call('ExitProcess', [RIGHT]);
    for (const [label, code] of /** @type {[string, number][]} */ ([['no count', NO_COUNT],
        ['stands', STANDS], ['waited', WAITED]]))
    {
        w.label(label);
        w.call('ExitProcess', [code]);
    }
});

/**
 * Two threads that stop each other, and one in and out of calls that both stop, each let go of by
 * who stopped it; the main one lets all of them go now and then, as two stopped by each other
 * stand for good on Windows too. Each has to get on.
 *
 * @param {32 | 64} bits
 */
const eachOther = bits=>{
    /** @param {string} other @param {string} own */
    const stopper = (other, own)=>({ args: 1, body: (/** @type {Writer} */ w)=>{
        w.label('again');
        for (const thread of [other, 'busy'])
        {
            w.call('SuspendThread', [held(thread)]);
            w.call('ResumeThread', [held(thread)]);
        }
        w.add(own, 1);
        w.compare('stop', 0, 0);
        w.jump('jz', 'again');
    } });
    return widthProgram(bits, {
        imports: { 'KERNEL32.dll': ['CreateThread', 'SuspendThread', 'ResumeThread', 'Sleep',
            'WaitForSingleObject', 'GetProcessHeap', 'HeapAlloc', 'HeapFree', 'ExitProcess'] },
        data: { one: 8, other: 8, busy: 8, heap: 8, block: 8, stop: 8, ones: 8, others: 8,
            calls: 8, rounds: 8 },
        routines: { first: stopper('other', 'ones'), second: stopper('one', 'others'),
            calling: { args: 1, body: w=>{
                w.label('again');
                w.call('HeapAlloc', [held('heap'), 8, 5000]);
                w.keep('block');
                w.call('HeapFree', [held('heap'), 0, held('block')]);
                w.call('Sleep', [0]);
                w.call('WaitForSingleObject', [held('one'), 1]);
                w.add('calls', 1);
                w.compare('stop', 0, 0);
                w.jump('jz', 'again');
            } } },
    }, w=>{
        const free = ()=>['one', 'other', 'busy'].forEach(thread=>
            w.call('ResumeThread', [held(thread)]));
        w.call('GetProcessHeap');
        w.keep('heap');
        for (const [thread, routine] of [['one', 'first'], ['other', 'second'],
            ['busy', 'calling']])
        {
            w.call('CreateThread', [0, 0, at(routine), 0, 4, 0]);
            w.keep(thread);
        }
        // Till each has gone round this often.
        w.label('waits');
        free();
        w.call('Sleep', [1]);
        for (const count of ['ones', 'others', 'calls'])
        {
            w.compare(count, 0, 100);
            w.put(0x0f, 0x92, 0xc0, 0x0f, 0xb6, 0xc0, 0x85, 0xc0); // setb al; movzx eax, al; test
            w.jump('jnz', 'waits');
        }
        w.store('stop', 0, 1);
        for (const thread of ['one', 'other', 'busy'])
        {
            w.label(`ends ${thread}`);
            free();
            w.call('WaitForSingleObject', [held(thread), 1]);
            w.test();
            w.jump('jnz', `ends ${thread}`);
        }
        w.call('ExitProcess', [RIGHT]);
    });
};

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const cores of [1, 2, 3])
    {
        for (const [what, made] of /** @type {const} */ ([
            ['a thread stopped as it ends is there, stopped once, or refused', ending],
            ['threads that stop each other and one in calls get on', eachOther]]))
        {
            test(`${what}, ${bits} bits, executors: ${cores}`, { timeout: 90_000 }, async()=>{
                const app = await createApp({ executable: made(bits), exitNotice: false,
                    cpu: { cores, eager: true } });
                try
                {
                    assert.equal((await app.run({ timeoutMs: 60_000 })) >>> 0, RIGHT);
                }
                finally
                {
                    await app.dispose();
                }
            });
        }
    }
}
