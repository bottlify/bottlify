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
