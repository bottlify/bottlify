/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of a thread bound to a processor no open executor plays (`processorHere` in the
 * kernel's scheduler): it runs on the process's own executor, by turns with the others, and both
 * GetCurrentProcessorNumber and `cpuid` name a processor of its mask, also after it changed the
 * mask while it ran. Two such threads that spin for each other get through.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { assemble, buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value @returns {number[]} */
const u32 = value=>[
    value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff,
];
/** @typedef {import('../../../tools/fixtures/make-pe.mjs').AsmPart} Part */
const WORKER_AT = 0x200;
/** Times each thread waits for the other by reading its count and nothing else. */
const ROUNDS = 200;

/**
 * Main and a worker, each bound to `masks[0]`, and from the middle on to `masks[1]`. The exit
 * code is the processors named that the mask of the moment has not.
 *
 * @param {32 | 64} bits @param {number[]} mainMasks @param {number[]} workerMasks
 */
const program = (bits, mainMasks, workerMasks)=>buildExe({
    bits,
    imports: { 'KERNEL32.dll': ['CreateThread', 'WaitForSingleObject', 'ExitProcess',
        'SetThreadAffinityMask', 'GetCurrentThread', 'GetCurrentProcessorNumber'] },
    codeSize: WORKER_AT + 0x200,
    data: { worker: u32(0).concat(u32(0)), wrong: u32(0), main: u32(0), other: u32(0) },
    code: ({ iat, at, code })=>{
        const wide = bits === 64;
        // [disp32] by way of an index byte: absolute at both widths.
        const absolute = (/** @type {number} */ reg, /** @type {number} */ address)=>
            [reg << 3 | 4, 0x25, ...u32(address)];
        const call = (/** @type {string} */ name)=>[0xff, ...absolute(2, iat(name))];
        /** SetThreadAffinityMask(GetCurrentThread(), edi) */
        const bind = [...call('GetCurrentThread'),
            ...wide ? [0x48, 0x89, 0xc1, 0x89, 0xfa] : [0x57, 0x50],
            ...call('SetThreadAffinityMask')];
        /** @param {string} name @returns {Part[]} */
        const checked = name=>[
            0x0f, 0xa3, 0xc7, //                                     bt edi, eax
            { jump: 'jb', to: name },
            0xff, ...absolute(0, at('wrong')), //                     inc dword [wrong]
            { label: name }];
        /** @param {number[]} masks @param {string} mine @param {string} theirs
         * @returns {Part[]} */
        const thread = (masks, mine, theirs)=>[
            0xbf, ...u32(masks[0]), ...bind, 0x31, 0xf6, //           edi the mask, esi the round
            { label: 'round' },
            ...call('GetCurrentProcessorNumber'), ...checked('called'),
            0xb8, ...u32(1), 0x31, 0xc9, 0x0f, 0xa2, //               cpuid(1)
            0xc1, 0xeb, 0x18, 0x89, 0xd8, ...checked('read'), //      ebx >> 24
            0xff, ...absolute(0, at(mine)), //                        inc dword [mine]
            0x8b, ...absolute(0, at(mine)), //                        mov eax, [mine]
            { label: 'spin' },
            0x39, ...absolute(0, at(theirs)), //                      cmp [theirs], eax
            { jump: 'jb', to: 'spin' },
            0xff, 0xc6, //                                            inc esi
            0x81, 0xfe, ...u32(ROUNDS / 2), { jump: 'jnz', to: 'same' },
            0xbf, ...u32(masks[1]), ...bind,
            { label: 'same' },
            0x81, 0xfe, ...u32(ROUNDS), { jump: 'jnz', to: 'round' }];
        const main = assemble([
            ...wide ? [
                0x48, 0x83, 0xec, 0x38, 0x31, 0xc9, 0x31, 0xd2, //    sub rsp, 56; ecx, edx = 0
                0x41, 0xb8, ...u32(code(WORKER_AT)), 0x45, 0x31, 0xc9, // r8d the worker, r9d = 0
                0x31, 0xc0, 0x48, 0x89, 0x44, 0x24, 0x20, 0x48, 0x89, 0x44, 0x24, 0x28,
                ...call('CreateThread'), 0x48, 0x89, ...absolute(0, at('worker')),
            ] : [
                0x6a, 0, 0x6a, 0, 0x6a, 0, 0x68, ...u32(code(WORKER_AT)), 0x6a, 0, 0x6a, 0,
                ...call('CreateThread'), 0x89, ...absolute(0, at('worker')),
            ],
            ...thread(mainMasks, 'main', 'other'),
            ...wide ? [0xba, ...u32(0xffffffff), 0x48, 0x8b, ...absolute(1, at('worker'))]
                : [0x6a, 0xff, 0xff, ...absolute(6, at('worker'))],
            ...call('WaitForSingleObject'),
            ...wide ? [0x8b, ...absolute(1, at('wrong'))] : [0xff, ...absolute(6, at('wrong'))],
            ...call('ExitProcess'),
        ]);
        assert.ok(main.length <= WORKER_AT, `main is ${main.length} bytes`);
        const worker = assemble([
            ...wide ? [0x48, 0x83, 0xec, 0x38] : [],
            ...thread(workerMasks, 'other', 'main'), 0x31, 0xc0,
            ...wide ? [0x48, 0x83, 0xc4, 0x38, 0xc3] : [0xc2, 4, 0],
        ]);
        return [...main, ...new Array(WORKER_AT - main.length).fill(0xcc), ...worker];
    },
});

for (const bits of /** @type {(32 | 64)[]} */ ([32, 64]))
{
    for (const [name, main, worker] of /** @type {[string, number[], number[]][]} */ ([
        ['one processor each, changed for the other\'s', [1, 2], [2, 1]],
        ['a processor neither has its executor open for', [2, 4], [4, 2]],
        ['masks of several', [6, 5], [3, 6]]]))
    {
        test(`two bound threads are told a processor of their mask and wait for each other, ${
            name} (${bits}-bit)`, { timeout: 120_000 }, async()=>{
            // By need, and two that spin for some seconds are not worth an executor yet.
            const app = await createApp({ executable: program(bits, main, worker),
                cpu: { cores: 3, eager: false } });
            try
            {
                assert.equal(await app.run({ timeoutMs: 100_000 }), 0, 'processors named wrong');
                const tables = /** @type {any[]} */ (await app.diagnostics());
                const { metrics } = tables.find(table=>table.name === 'kernel');
                const scheduler = metrics.scheduler ?? metrics;
                assert.equal(scheduler.executorSlices, 0, 'all of it on the process\'s own');
                // The one that spins gives way at its quantum's end: a switch a wait, 11 turns.
                assert.ok(scheduler.switches >= ROUNDS && scheduler.switches <= ROUNDS * 1.5,
                    `${scheduler.switches} switches for ${ROUNDS} waits`);
                assert.ok(scheduler.turns <= ROUNDS * 25, `${scheduler.turns} turns`);
            }
            finally
            {
                await app.dispose();
            }
        });
    }
}
