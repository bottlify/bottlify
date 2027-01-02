/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a thread's priority does to the one running: on one processor a thread put above
 * its creator has run by the creator's next instruction, and one left level with it has not.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../../app.js';
import { assemble, buildExe } from '../../../../../../tools/fixtures/make-pe.mjs';

const CREATE_SUSPENDED = 4;
const WORKER_AT = 0x100;

/** @param {number} value @returns {number[]} */
const u32 = value=>[
    value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff,
];

/**
 * Exits with the flag the second thread sets, read right after its priority was.
 *
 * @param {number} priority @param {boolean} suspended  created so, and resumed once it is set
 */
function program(priority, suspended){
    return buildExe({
        imports: { 'KERNEL32.dll': ['CreateThread', 'SetThreadPriority', 'ResumeThread',
            'ExitProcess'] },
        codeSize: WORKER_AT + 0x20,
        data: { flag: u32(0), handle: u32(0) },
        code: ({ iat, at, code })=>{
            /** @param {string} name */
            const call = name=>[0xff, 0x15, ...u32(iat(name))];
            const main = assemble([
                // CreateThread(NULL, 0, worker, NULL, flags, NULL)
                0x6a, 0x00, 0x6a, suspended ? CREATE_SUSPENDED : 0, 0x6a, 0x00,
                0x68, ...u32(code(WORKER_AT)), 0x6a, 0x00, 0x6a, 0x00, ...call('CreateThread'),
                0xa3, ...u32(at('handle')),
                // SetThreadPriority(handle, priority)
                0x6a, priority & 0xff, 0x50, ...call('SetThreadPriority'),
                // ResumeThread(handle)
                ...(suspended ? [0xff, 0x35, ...u32(at('handle')), ...call('ResumeThread')] : []),
                // ExitProcess(flag)
                0xff, 0x35, ...u32(at('flag')), ...call('ExitProcess'),
            ]);
            const worker = [0xc7, 0x05, ...u32(at('flag')), ...u32(1), 0x31, 0xc0, 0xc2, 0x04, 0];
            return [...main, ...new Array(WORKER_AT - main.length).fill(0xcc), ...worker];
        },
    });
}

for (const [priority, suspended, ran] of /** @type {[number, boolean, number][]} */ ([
    [15, false, 1], [1, false, 1], [15, true, 1], [0, false, 0], [-1, true, 0]]))
{
    test(`a thread of priority ${priority}${suspended ? ', resumed,' : ''} ${
        ran ? 'has run' : 'waits'} as its creator goes on`, async()=>{
        const app = await createApp({ executable: program(priority, suspended),
            cpu: { cores: 1 } });
        try
        {
            assert.equal(await app.run({ timeoutMs: 60_000 }), ran);
        }
        finally
        {
            await app.dispose();
        }
    });
}
