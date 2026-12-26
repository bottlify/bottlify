/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of the process's own executor kept for the host's answers
 * (`freeTarget` in the kernel's scheduler): a main thread pinned to the first
 * processor computes, a worker pinned to another calls into the host every
 * hundred instructions, and both ask which processor they are on throughout.
 * The first processor is played by another executor, the process's own playing
 * one nothing is pinned to, and no thread is told of a processor its mask does
 * not name.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { assemble, buildExe } from '../../../tools/fixtures/make-pe.mjs';
import { held, u32, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const WORKER_AT = 0x200;
/**
 * The worker's calls, two each. A tenth of the three million it made: every
 * one crossing between two threads that a busy machine schedules in turn, a
 * run took past two minutes with four busy processes beside the suite.
 */
const ROUNDS = 300_000;
const OUTER = 100;
const INNER = 400_000;

/**
 * Main pinned to processor 0 computing a little, then waiting; a worker pinned
 * to processor `workerProcessor` calling the host.
 *
 * @param {number} workerProcessor
 */
function buildProgram(workerProcessor){
    return buildExe({
        imports: { 'KERNEL32.dll': ['CreateThread', 'WaitForSingleObject', 'ExitProcess',
            'SetThreadAffinityMask', 'GetCurrentThread', 'GetCurrentProcessorNumber', 'GetACP'] },
        codeSize: WORKER_AT + 0x100,
        data: { worker: u32(0), mainWrong: u32(0), workerWrong: u32(0) },
        code: ({ iat, at, code })=>{
            /** @param {string} name */
            const call = name=>[0xff, 0x15, ...u32(iat(name))];
            /**
             * SetThreadAffinityMask(GetCurrentThread(), mask)
             * @param {number} mask @returns {any[]}
             */
            const pin = mask=>[...call('GetCurrentThread'), 0x6a, mask, 0x50,
                ...call('SetThreadAffinityMask')];
            /**
             * Counts the processor asked for not being `want` at `slot`.
             * @param {number} want @param {string} slot @returns {any[]}
             */
            const check = (want, slot)=>[...call('GetCurrentProcessorNumber'),
                0x83, 0xf8, want, //                                   cmp eax, want
                { jump: 'jz', to: `${slot}Right` },
                0xff, 0x05, ...u32(at(slot)), //                        inc dword [slot]
                { label: `${slot}Right` }];
            const main = assemble([
                ...pin(1),
                // CreateThread(NULL, 0, worker, NULL, 0, NULL)
                0x6a, 0x00, 0x6a, 0x00, 0x6a, 0x00, 0x68, ...u32(code(WORKER_AT)),
                0x6a, 0x00, 0x6a, 0x00, ...call('CreateThread'), 0xa3, ...u32(at('worker')),
                0xbe, ...u32(OUTER), //                                 mov esi, OUTER
                { label: 'outer' },
                0xb9, ...u32(INNER), //                                 mov ecx, INNER
                { label: 'inner' },
                0x49, { jump: 'jnz', to: 'inner' }, //                  dec ecx; jnz inner
                ...check(0, 'mainWrong'),
                0x4e, { jump: 'jnz', to: 'outer' }, //                  dec esi; jnz outer
                0x6a, 0xff, 0xff, 0x35, ...u32(at('worker')), ...call('WaitForSingleObject'),
                // ExitProcess(mainWrong + workerWrong << 16)
                0xa1, ...u32(at('workerWrong')), 0xc1, 0xe0, 0x10, //   mov eax, [w]; shl eax, 16
                0x03, 0x05, ...u32(at('mainWrong')), //                 add eax, [mainWrong]
                0x50, ...call('ExitProcess'),
            ]);
            const worker = assemble([
                ...pin(1 << workerProcessor),
                0xbe, ...u32(ROUNDS), //                                mov esi, ROUNDS
                { label: 'round' },
                ...call('GetACP'),
                ...check(workerProcessor, 'workerWrong'),
                0xb9, ...u32(30), //                                    mov ecx, 30
                { label: 'spin' },
                0x49, { jump: 'jnz', to: 'spin' }, //                   dec ecx; jnz spin
                0x4e, { jump: 'jnz', to: 'round' }, //                  dec esi; jnz round
                0x31, 0xc0, 0xc2, 0x04, 0x00, //                        xor eax, eax; ret 4
            ]);
            if (main.length > WORKER_AT)
            {
                throw new Error(`main is ${main.length} bytes`);
            }
            return [...main, ...new Array(WORKER_AT - main.length).fill(0xcc), ...worker];
        },
    });
}

test('the main thread pinned to the first processor runs on another executor, the process\'s'
    + ' own playing a processor nothing is pinned to, and no thread is told of a processor its'
    + ' mask does not name', { timeout: 900_000 }, async()=>{
    // No executor closed as idle: main waits on a slow machine past the time a spare
    // one is kept, and another then plays its processor.
    const app = await createApp({ windows: 'auto', executable: buildProgram(2),
        cpu: { cores: 3, executorNeed: { closeAfter: Infinity } } });
    try
    {
        // Bounded by the test, not the run: alone it takes about 20 s, under the
        // whole suite and other runs beside it (a load of 12 on four cores) past 120.
        const code = await app.run({ timeoutMs: 840_000 }) >>> 0;
        assert.equal(code, 0, `${code & 0xffff} wrong answers to main, ${code >>> 16} to the`
            + ' worker');
        const tables = await app.diagnostics();
        const kernel = (Array.isArray(tables) ? tables : []).find(table=>table.name === 'kernel');
        const scheduler = kernel?.metrics?.scheduler ?? kernel?.metrics ?? null;
        // Main asks which processor it is on throughout: told 0 every time, with
        // the first processor played by executor 1, it ran there and never here.
        assert.match(String(scheduler?.played ?? null), /^1,0 after \d+$/,
            'the first processor played by executor 1, the second by this one');
    }
    finally
    {
        await app.dispose();
    }
});

/** The mask of every processor of two. */
const BOTH = 3;
const INFINITE = 0xffffffff;
const CREATE_SUSPENDED = 4;

/**
 * Threads on one processor hand the turn round `ROUNDS_EACH` times, each looking for its own in a
 * loop that waits for nothing: one goes on only once the others have had the processor.
 *
 * @param {32 | 64} bits
 * @param {{ threads: number, mask: number, pinned: 'by its maker' | 'by itself', lifted?: boolean,
 *     calls?: boolean }} how  `lifted`: each gives its mask back half way; `calls`: a look calls
 *     into the host
 */
function turnsProgram(bits, { threads, mask, pinned, lifted = false, calls = false }){
    const each = Array.from({ length: threads }, (_, at)=>at);
    const DWORD = 4;
    const QWORD = 8;
    return widthProgram(bits, {
        imports: { 'KERNEL32.dll': ['CreateThread', 'WaitForSingleObject', 'ResumeThread',
            'SetThreadAffinityMask', 'GetCurrentThread', 'GetACP', 'ExitProcess'] },
        data: { turn: DWORD, done: DWORD, ...Object.fromEntries(each.flatMap(one=>[
            [`thread${one}`, QWORD], [`self${one}`, QWORD], [`left${one}`, u32(ROUNDS_EACH)]])) },
        routines: Object.fromEntries(each.map(one=>[`run${one}`, { args: 1, body: w=>{
            const pin = (/** @type {number} */ to)=>
                w.call('SetThreadAffinityMask', [held(`self${one}`), to]);
            w.call('GetCurrentThread');
            w.keep(`self${one}`);
            if (pinned === 'by itself')
            {
                pin(mask);
            }
            w.label('look');
            if (calls)
            {
                w.call('GetACP');
            }
            w.compare('turn', 0, one);
            w.jump('jnz', 'look');
            w.add('done', 1);
            w.add(`left${one}`, -1);
            w.store('turn', 0, (one + 1) % threads);
            if (lifted)
            {
                w.compare(`left${one}`, 0, ROUNDS_EACH / 2);
                w.jump('jnz', 'on');
                pin(BOTH);
                w.label('on');
            }
            w.compare(`left${one}`, 0, 0);
            w.jump('jnz', 'look');
        } }])),
    }, w=>{
        for (const one of each)
        {
            w.call('CreateThread', [0, 0, { address: `run${one}` }, 0, CREATE_SUSPENDED, 0]);
            w.keep(`thread${one}`);
            if (pinned === 'by its maker')
            {
                w.call('SetThreadAffinityMask', [held(`thread${one}`), mask]);
            }
        }
        each.forEach(one=>w.call('ResumeThread', [held(`thread${one}`)]));
        each.forEach(one=>w.call('WaitForSingleObject', [held(`thread${one}`), INFINITE]));
        w.foldWord('done');
        w.exit();
    });
}
const ROUNDS_EACH = 10;

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const how of /** @type {Parameters<typeof turnsProgram>[1][]} */ ([
        { threads: 2, mask: 1, pinned: 'by its maker' },
        { threads: 2, mask: 2, pinned: 'by its maker' },
        { threads: 2, mask: 1, pinned: 'by itself' },
        { threads: 2, mask: 2, pinned: 'by itself' },
        { threads: 2, mask: 2, pinned: 'by itself', calls: true },
        { threads: 2, mask: 2, pinned: 'by itself', lifted: true },
        { threads: 3, mask: 2, pinned: 'by itself' },
        { threads: 3, mask: 1, pinned: 'by its maker', calls: true },
    ]))
    {
        test(`threads pinned to one processor have it by turns: ${bits} bits, ${
            JSON.stringify(how)}`, { timeout: 180_000 }, async t=>{
            // One that had run on the process's own executor and was pinned away stood ready for
            // ever, its executor given to the other at every turn.
            const app = await createApp({ executable: turnsProgram(bits, how),
                exitNotice: false, cpu: { cores: 2, eager: true } });
            t.after(()=>app.dispose());
            assert.equal(await app.run({ timeoutMs: 100_000 }), how.threads * ROUNDS_EACH);
        });
    }
}
