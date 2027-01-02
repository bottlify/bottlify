/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The process's environment read with no call, out of PEB->ProcessParameters->Environment, by a
 * program of either width: the block GetEnvironmentStringsW answers, as the program starts and
 * after it takes the first variable off.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { at, held, run, widthProgram } from '../../../tools/fixtures/width-program.mjs';

/** The Environment of the block FS:[0x30] or GS:[0x60] points at, into EAX or RAX. */
const READ = { 32: [0x64, 0xa1, 0x30, 0, 0, 0, 0x8b, 0x40, 0x10, 0x8b, 0x40, 0x48],
    64: [0x65, 0x48, 0x8b, 0x04, 0x25, 0x60, 0, 0, 0, 0x48, 0x8b, 0x40, 0x20,
        0x48, 0x8b, 0x80, 0x80, 0, 0, 0] };

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`PEB->ProcessParameters->Environment is the environment, ${bits}-bit`, async()=>{
        const executable = widthProgram(bits, {
            imports: { 'KERNEL32.dll': ['GetEnvironmentStringsW', 'SetEnvironmentVariableA',
                'lstrcmpW', 'lstrlenW', 'ExitProcess'] },
            data: { read: 8, answered: 8 }, text: { first: 'FIRST' },
        }, w=>{
            for (const length of ['FIRST=1'.length, 'SECOND=22'.length])
            {
                w.put(...READ[bits]);
                w.keep('read');
                w.call('GetEnvironmentStringsW');
                w.keep('answered');
                w.call('lstrcmpW', [held('read'), held('answered')]);
                w.test();
                w.jump('jnz', 'wrong');
                w.call('lstrlenW', [held('read')]);
                w.put(0x83, 0xf8, length); // cmp eax, length
                w.jump('jnz', 'wrong');
                w.call('SetEnvironmentVariableA', [at('first'), 0]);
            }
            w.call('ExitProcess', [7]);
            w.label('wrong');
            w.call('ExitProcess', [1]);
        });
        assert.equal((await run(executable, /^$/,
            { environment: { FIRST: '1', SECOND: '22' } })).code, 7);
    });
}
