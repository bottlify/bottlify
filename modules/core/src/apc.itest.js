/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Asynchronous procedure calls, as a compiled program queues and waits for
 * them: run by their thread in an alertable wait and never in any other, from
 * QueueUserAPC and from a waitable timer's completion routine. The fixture is
 * built by `scripts/build-fixtures.mjs` and prints one line per property.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';
import { callProgram } from '../../../tools/fixtures/call-program.mjs';
import { fixedPastFourGiB } from './fixed-base.fixture.js';

test('APCs run in alertable waits, on their own thread, and nowhere else', { timeout: 60000 },
    async t=>{
        const exe = await readFile(new URL('../test/fixtures/apc.exe', import.meta.url));
        const app = await createApp({
            executable: new Uint8Array(exe),
        });
        t.after(()=>app.dispose());
        /** @type {string[]} */
        const output = [];
        app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>
            output.push(text));

        const code = await app.run({ timeoutMs: 20000 });

        const lines = output.join('').split('\r\n').filter(Boolean);
        assert.deepEqual(lines.filter(line=>!line.startsWith('ok   ')), [],
            `every property holds:\n${output.join('')}`);
        assert.equal(lines.length, 9, 'and every one was reached');
        assert.equal(code, 0);
    });

const INFINITE = 0xffffffff;
/** One parameter with a high half, as the program's exit code counts it. */
const HIGH = 2 ** 24;

/** @param {32 | 64} bits @param {number} [imageBase] */
const wokenProgram = (bits, imageBase)=>callProgram({
    bits,
    imageBase,
    imports: { 'KERNEL32.dll': ['Sleep', 'SleepEx', 'CreateThread', 'QueueUserAPC'],
        'ntdll.dll': ['NtQueueApcThread'] },
    cells: ['user', 'first', 'second', 'third', 'answer', 'moved'],
    variables: ['thread'],
    routines: {
        // What the wait answered, and how far the stack is from where it was.
        waiter: { count: 1, then: p=>{
            const rex = p.long ? [0x48] : [];
            for (let wait = 0; wait < 2; wait++)
            {
                p.bytes.push(...rex, 0x89, 0xe3); // mov ebx, esp
                p.call('SleepEx', INFINITE, 1);
                p.keep('answer');
                p.bytes.push(...rex, 0x89, 0xe0, ...rex, 0x29, 0xd8, // mov eax, esp; sub eax, ebx
                    ...rex, 0x89, 0xdc); // mov esp, ebx
                p.keep('moved');
            }
        } },
        user: { count: 1, adds: { user: 0 } },
        native: { count: 3, adds: { first: 0, second: 1, third: 2 } },
    },
    main: p=>{
        p.call('CreateThread', 0, 0, p.routine('waiter'), 0, 0, 0);
        p.keep('thread');
        p.call('Sleep', 50);
        p.call('QueueUserAPC', p.routine('user'), { of: 'thread' }, p.parameter(0x1000));
        p.call('Sleep', 50);
        p.call('NtQueueApcThread', { of: 'thread' }, p.routine('native'), p.parameter(0x20000),
            p.parameter(0x300000), p.parameter(0x400000));
        p.call('Sleep', 50);
    },
});

for (const [name, executable, highs] of /** @type {const} */ ([
    ['32-bit', wokenProgram(32), 0],
    ['64-bit', wokenProgram(64), 4],
    ['64-bit past 4 GiB', fixedPastFourGiB(wokenProgram(64, 0x140000000)), 4],
]))
{
    test(`a wait an APC ends returns where it was called, on its own stack, ${name}`,
        { timeout: 60_000 }, async t=>{
            const app = await createApp({ executable });
            t.after(()=>app.dispose());
            const code = await app.run({ timeoutMs: 20_000 });
            assert.equal((code >>> 0).toString(16), (0x7210c0 + highs * HIGH).toString(16));
        });
}
