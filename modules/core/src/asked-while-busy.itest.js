/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread on another executor that asks the host is answered at once, not at the end of the
 * turn the engine's own executor runs: its ask interrupts that thread at the next back edge or
 * call of its own (`beforeTrap`), whatever it does - goes round cheap calls or computes.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';
import { createApp } from './app.js';

const ASKS = 2000;
/** At the mean: 10 to 33 us on a free machine. */
const ANSWERED_NS = 1_000_000;

/** @param {number} value */
const u32 = value=>[...new Uint8Array(Uint32Array.of(value).buffer)];

/**
 * What the main thread goes round meanwhile.
 *
 * @type {Record<string, (call: any, at: any) => number[]>}
 */
const ROUNDS = {
    'cheap calls': (call, at)=>[...[1, 0, 0, 0].flatMap(n=>[0x68, ...u32(n)]),
        0x68, ...u32(at('msg')), ...call('PeekMessageA')],
    'a computation': ()=>[0xb9, ...u32(1000), 0x69, 0xc0, ...u32(1664525), 0x49, 0x75, 0xf7],
};

for (const [name, round] of Object.entries(ROUNDS))
{
    test(`a thread of another executor is answered while the engine's own goes round ${name}`,
        { timeout: 60_000 }, async t=>{
            const app = await createApp({ cpu: { cores: 2 }, exitNotice: false,
                executable: buildExe({ codeSize: 0x200,
                    imports: { 'KERNEL32.dll': ['CreateThread', 'ExitProcess', 'GetLogicalDrives',
                        'QueryPerformanceCounter', 'SetThreadAffinityMask', 'GetCurrentThread'],
                    'USER32.dll': ['PeekMessageA'] },
                    data: { msg: new Array(32).fill(0), from: new Array(8).fill(0),
                        to: new Array(8).fill(0) },
                    code: ({ iat, at, code })=>{
                        const call = (/** @type {string} */ one)=>[0xff, 0x15, ...u32(iat(one))];
                        const push = (/** @type {number} */ value)=>[0x68, ...u32(value)];
                        const ROUTINE = 0x100;
                        const pin = (/** @type {number} */ mask)=>[...push(mask),
                            ...call('GetCurrentThread'), 0x50, ...call('SetThreadAffinityMask')];
                        const main = [...pin(1), ...push(0), ...push(0), ...push(0),
                            ...push(code(ROUTINE)), ...push(0), ...push(0),
                            ...call('CreateThread')];
                        const loop = round(call, at);
                        main.push(...loop, 0xe9, ...u32(-(loop.length + 5)));
                        const clock = (/** @type {string} */ into)=>[...push(at(into)),
                            ...call('QueryPerformanceCounter')];
                        // ebx: the asks left. The mean answer, in the counter's nanoseconds.
                        const asks = [...call('GetLogicalDrives'), 0x4b, 0x75, 0xf7];
                        const thread = [...pin(2), 0xbb, ...u32(ASKS), ...clock('from'), ...asks,
                            ...clock('to'), 0xa1, ...u32(at('to')),
                            0x8b, 0x15, ...u32(at('to') + 4),
                            0x2b, 0x05, ...u32(at('from')), 0x1b, 0x15, ...u32(at('from') + 4),
                            0xb9, ...u32(ASKS), 0xf7, 0xf1, 0x50, ...call('ExitProcess')];
                        const bytes = new Array(0x200).fill(0xcc);
                        bytes.splice(0, main.length, ...main);
                        bytes.splice(ROUTINE, thread.length, ...thread);
                        return bytes;
                    } }) });
            t.after(()=>app.dispose());
            const mean = (await app.run({ timeoutMs: 40_000 })) >>> 0;
            assert.ok(mean < ANSWERED_NS, `${(mean / 1000).toFixed(0)} us an answer`);
        });
}
