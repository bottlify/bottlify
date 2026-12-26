/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * No wait is shorter than asked by any clock that moves in ticks: the milliseconds since boot,
 * the system time, and that in the page every process has. They move at one tick, and a wait
 * ends at it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { at, u32, widthProgram } from '../../../tools/fixtures/width-program.mjs';

/** @typedef {import('../../../tools/fixtures/width-program.mjs').Writer} Writer */

const WAITS = 60;
const WAIT_MS = 5;
/** KUSER_SHARED_DATA's SystemTime, its low dword, in hundreds of nanoseconds. */
const SHARED_SYSTEM_TIME = 0x7ffe0014;
const MS = 10_000;

/** Each clock into the dword `now`, and how many of its units a wait is.
 * @type {Record<string, { read: (w: Writer) => void, units: number }>} */
const CLOCKS = {
    GetTickCount: { units: WAIT_MS, read(w){
        w.call('GetTickCount');
        w.keep('now');
    } },
    timeGetTime: { units: WAIT_MS, read(w){
        w.call('timeGetTime');
        w.keep('now');
    } },
    GetSystemTimeAsFileTime: { units: WAIT_MS * MS, read: w=>
        w.call('GetSystemTimeAsFileTime', [at('now')]) },
    NtQuerySystemTime: { units: WAIT_MS * MS, read: w=>
        w.call('NtQuerySystemTime', [at('now')]) },
    'the shared page': { units: WAIT_MS * MS, read(w){
        // mov eax, SHARED_SYSTEM_TIME; mov eax, [rax]
        w.put(0xb8, ...u32(SHARED_SYSTEM_TIME), 0x8b, 0x00);
        w.keep('now');
    } },
};

for (const [bits, cores] of /** @type {[32 | 64, number][]} */ ([[32, 1], [64, 1], [32, 2], [64, 2]]))
{
    for (const [clock, { read, units }] of Object.entries(CLOCKS))
    {
        test(`a wait is not short by ${clock}: ${bits} bits, executors: ${cores}`,
            { timeout: 60_000 }, async t=>{
                const app = await createApp({ exitNotice: false, cpu: { cores, eager: cores > 1 },
                    executable: widthProgram(bits, {
                        imports: { 'KERNEL32.dll': ['Sleep', 'GetTickCount',
                            'GetSystemTimeAsFileTime', 'ExitProcess'],
                        'WINMM.dll': ['timeGetTime'], 'ntdll.dll': ['NtQuerySystemTime'] },
                        data: { now: 8, began: 8, spin: 4, left: u32(WAITS) },
                    }, w=>{
                        w.label('again');
                        // Of a length that changes: each wait begins elsewhere in a tick.
                        w.copy('left', 0, 'spin');
                        w.label('spinning');
                        w.call('GetTickCount');
                        w.add('spin', -1);
                        w.compare('spin', 0, 0);
                        w.jump('jnz', 'spinning');
                        read(w);
                        w.copy('now', 0, 'began');
                        w.call('Sleep', [WAIT_MS]);
                        read(w);
                        // The one before into EDX; what passed against the units of a wait:
                        // EAX is -1 for a short one, taken from EDI, which counts them.
                        w.copy('began', 0, 'spin');
                        w.put(0x89, 0xc2); // mov edx, eax
                        w.copy('now', 0, 'spin');
                        w.put(0x29, 0xd0); // sub eax, edx
                        w.put(0x3d, ...u32(units), 0x19, 0xc0); // cmp eax, units; sbb eax, eax
                        w.put(0x29, 0xc7); // sub edi, eax
                        w.add('left', -1);
                        w.compare('left', 0, 0);
                        w.jump('jnz', 'again');
                        w.exit();
                    }) });
                t.after(()=>app.dispose());
                assert.equal(await app.run({ timeoutMs: 40_000 }), 0, 'waits that were short');
            });
    }
}
