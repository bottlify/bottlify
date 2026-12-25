/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */


/**
 * What a program finds of the run's other processes: a child lists its parent beside itself in a
 * snapshot, on the one thread of the run and in a worker of its own alike.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value */
const u32 = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];
/** What each process found alone adds to the answer, and the parent's by its id. */
const PARENT = 0x100;

/**
 * A program that starts itself again and ends with its child's code; the child ends with how many
 * processes a snapshot holds, and `PARENT` where one of them has the id its own entry names as
 * its parent.
 */
const program = ()=>buildExe({
    imports: { 'KERNEL32.dll': ['CreateToolhelp32Snapshot', 'Process32First', 'Process32Next',
        'ExitProcess', 'GetCommandLineA', 'CreateProcessA', 'WaitForSingleObject',
        'GetExitCodeProcess', 'GetCurrentProcessId'] },
    data: { entry: u32(296).concat(new Array(292).fill(0)), startup: u32(68).concat(
        new Array(64).fill(0)), made: new Array(16).fill(0), code: u32(0), parent: u32(0),
    line: [...'C:\\App\\list.exe d'].map(one=>one.charCodeAt(0)).concat(0) },
    codeSize: 0x200,
    code: ({ iat, at })=>{
        const call = (/** @type {string} */ name)=>[0xff, 0x15, ...u32(iat(name))];
        const push = (/** @type {number} */ value)=>[0x68, ...u32(value)];
        const started = [...push(at('made')), ...push(at('startup')), 0x6a, 0, 0x6a, 0, 0x6a, 0,
            0x6a, 0, 0x6a, 0, 0x6a, 0, ...push(at('line')), 0x6a, 0, ...call('CreateProcessA'),
            0x6a, 0xff, 0xff, 0x35, ...u32(at('made')), ...call('WaitForSingleObject'),
            ...push(at('code')), 0xff, 0x35, ...u32(at('made')), ...call('GetExitCodeProcess'),
            0xff, 0x35, ...u32(at('code')), ...call('ExitProcess')];
        // One walk of a snapshot, `look` done at each entry (its id at +8, its parent's at +24).
        const walk = (/** @type {number[]} */ look)=>{
            const step = [...look, ...push(at('entry')), 0x56, ...call('Process32Next'),
                0x85, 0xc0];
            return [0x6a, 0, 0x6a, 2, ...call('CreateToolhelp32Snapshot'), 0x89, 0xc6,
                ...push(at('entry')), 0x56, ...call('Process32First'),
                ...step, 0x75, 256 - step.length - 2];
        };
        const entry = at('entry');
        const listed = [...call('GetCurrentProcessId'), 0x89, 0xc7, 0x31, 0xdb, // edi own, ebx 0
            // cmp [id], edi; jne +10; mov eax, [parent]; mov [parent kept], eax
            ...walk([0x39, 0x3d, ...u32(entry + 8), 0x75, 10, 0xa1, ...u32(entry + 24),
                0xa3, ...u32(at('parent'))]),
            // inc ebx; mov eax, [id]; cmp eax, [parent kept]; jne +6; add ebx, PARENT
            ...walk([0x43, 0xa1, ...u32(entry + 8), 0x3b, 0x05, ...u32(at('parent')), 0x75, 6,
                0x81, 0xc3, ...u32(PARENT)]),
            0x53, ...call('ExitProcess')];
        // The last character of its line: a child's is d.
        return [...call('GetCommandLineA'), 0x40, 0x80, 0x78, 0xff, 0, 0x75, 0xf9,
            0x80, 0x78, 0xfe, 0x64, 0x0f, 0x84, ...u32(started.length), ...started, ...listed];
    },
});

for (const concurrency of /** @type {const} */ ([1, 2]))
{
    test(`a child finds its parent among the run's processes, concurrency ${concurrency}`,
        { timeout: 60_000 }, async t=>{
            const executable = program();
            const app = await createApp({ executable, imagePath: 'C:\\App\\list.exe',
                commandLine: 'list.exe', concurrency, storage: { load: async()=>({ files: [
                    { path: 'C:\\App\\list.exe', bytes: new Uint8Array(executable) }] }) } });
            t.after(()=>app.dispose());
            assert.equal(await app.run({ timeoutMs: 40_000 }), PARENT + 2);
        });
}
