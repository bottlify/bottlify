/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program runs until it ends or is stopped, however long: a limit is there for who names
 * one. What ends the run's program without its exit - its limit, a fault nothing handles - rejects
 * `run()` with its reason, whether the program runs on the engine's thread or in a worker of
 * its own; a child ended so ends alone, and its parent's code is the run's. A time named is
 * the run's, what the program started and left with it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';
import { programOf } from '../../../tools/fixtures/file-programs.mjs';

/** A program of these bytes alone. @param {number[]} bytes */
const program = bytes=>buildExe({ imports: { 'KERNEL32.dll': ['ExitProcess'] },
    code: ()=>bytes });
/** jmp $ */
const SPINS = [0xeb, 0xfe];
/** The turns a run was once given where it named none. */
const ONCE_MOST = 200_000;
/** Counts far past `ONCE_MOST`, a few rounds a turn at the least, then exits with 5. */
const counting = ()=>buildExe({ imports: { 'KERNEL32.dll': ['ExitProcess'] }, code: ({ iat })=>{
    const [count, exit] = [5 * ONCE_MOST, iat('ExitProcess')].map(
        value=>[value & 255, value >> 8 & 255, value >> 16 & 255, value >> 24 & 255]);
    // mov ebx, count; dec ebx; jnz back; push 5; call [ExitProcess]
    return [0xbb, ...count, 0x4b, 0x75, 0xfd, 0x6a, 5, 0xff, 0x15, ...exit];
} });
/** xor eax, eax; mov [eax], eax */
const FAULTS = [0x31, 0xc0, 0x89, 0x00];

/**
 * @param {Record<string, any>} options @param {any} limit
 * @param {(event: any) => any} [failed]  told each `error` event
 */
async function outcome(options, limit, failed = ()=>{}){
    const app = await createApp(/** @type {any} */ (options));
    app.on('error', failed);
    try
    {
        return await app.run(limit).then((/** @type {number} */ code)=>({ code }),
            (/** @type {any} */ error)=>({ reason: error.reason, message: error.message }));
    }
    finally
    {
        await app.dispose();
    }
}

for (const concurrency of [1, 2])
{
    for (const [how, bytes, limit, reason] of /** @type {[string, number[], any, string][]} */ ([
        ['at its time', SPINS, { timeoutMs: 1500 }, 'runaway'],
        ['by its turns', SPINS, { maxTurns: 40 }, 'runaway'],
        ['by a fault', FAULTS, { timeoutMs: 30000 }, 'guest-fault']]))
    {
        test(`run() rejects with why the program was ended ${how}: concurrency ${concurrency}`,
            { timeout: 60000 }, async()=>{
                const ended = await outcome({ executable: program(bytes), concurrency }, limit);
                assert.equal(ended.reason, reason, JSON.stringify(ended));
                assert.ok(ended.message.length > 0);
            });
    }

    test(`an async handler of \`error\` leaves run() its reason: concurrency ${concurrency}`,
        { timeout: 60000 }, async()=>{
            const ended = await outcome({ executable: program(FAULTS), concurrency },
                { timeoutMs: 30000 }, async()=>{});
            assert.equal(ended.reason, 'guest-fault', JSON.stringify(ended));
        });

    test(`a program goes on past ${ONCE_MOST} turns unless they are named its limit:`
        + ` concurrency ${concurrency}`, { timeout: 60000 }, async()=>{
        // A turn an instruction, so that they are soon past.
        const options = ()=>({ executable: counting(), concurrency, quantum: 1 });
        assert.equal((await outcome(options(), { maxTurns: ONCE_MOST })).reason, 'runaway');
        assert.deepEqual(await outcome(options(), undefined), { code: 5 });
    });

    test(`a child that faults ends alone: concurrency ${concurrency}`, { timeout: 60000 },
        async()=>{
            const child = 'C:\\App\\child.exe';
            const ended = await outcome({ concurrency, files: [{ path: child,
                bytes: program(FAULTS) }], executable: programOf(32, [
                { call: 'CreateProcessA', with: [{ text: child }, 0, 0, 0, 0, 0, 0, 0,
                    { to: 'v:start' }, { to: 'v:made' }] },
                { call: 'WaitForSingleObject', with: [{ of: 'made' }, -1] },
                { call: 'Sleep', with: [100] }]) }, { timeoutMs: 30000 });
            assert.deepEqual(ended, { code: 0 });
        });

    for (const [how, last, reason] of /** @type {[string, any[], string][]} */ ([
        ['exited', [], 'runaway'],
        // Still running itself, it is told once, by its own loop.
        ['waits', [{ call: 'Sleep', with: [-1] }], 'runaway'],
        // Memory that is not there read: its fault is why the run failed, told as it came.
        ['fell', [{ call: 'GetModuleHandleA', with: [{ text: 'none.dll' }], into: 'none' },
            { peek: 'none', at: 16 }], 'guest-fault']]))
    {
        test(`a run's time ends a child whose parent ${how}: concurrency ${concurrency}`,
            { timeout: 60000 }, async()=>{
                const child = 'C:\\App\\child.exe';
                /** @type {string[]} */
                const told = [];
                const begun = performance.now();
                const ended = await outcome({ concurrency, files: [{ path: child,
                    bytes: program(SPINS) }], executable: programOf(32, [
                    { call: 'CreateProcessA', with: [{ text: child }, 0, 0, 0, 0, 0, 0, 0,
                        { to: 'v:start' }, { to: 'v:made' }] },
                    { call: 'Sleep', with: [100] }, ...last]) }, { timeoutMs: 5000 },
                event=>{
                    told.push(event.reason);
                });
                assert.equal(ended.reason, reason, JSON.stringify(ended));
                // A process ended in a worker is told as one too.
                assert.deepEqual(told.filter(one=>one !== 'process'),
                    reason === 'runaway' ? [reason] : [reason, 'runaway']);
                assert.ok(performance.now() - begun > 5000, 'the child went on until then');
            });
    }
}
