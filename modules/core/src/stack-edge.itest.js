/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The top of the first thread's stack: its last bytes are the program's, and an access that
 * runs past them faults, at both widths, through the frame table and in one run - but for a
 * read in one run, which tests no page of memory never given. The thread itself begins a frame
 * below the top, since the last frame is dear to reach through the table.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { assemble, buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value @returns {number[]} */
const u32 = value=>[
    value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff,
];

/** The block's StackBase into ebx, or rbx. */
const STACK_BASE = { 32: [0x64, 0x8b, 0x1d, ...u32(4)],
    64: [0x65, 0x48, 0x8b, 0x1c, 0x25, ...u32(8)] };
const TURNS = 200_000;

/**
 * Exits with what `body` leaves in eax.
 *
 * @param {32 | 64} bits @param {any[]} body
 */
const programOf = (bits, body)=>buildExe({ bits, codeSize: 0x100,
    imports: { 'KERNEL32.dll': ['ExitProcess'] },
    code: ({ iat, code })=>{
        const bytes = assemble([...STACK_BASE[bits], ...body,
            ...bits === 32 ? [0x50] : [0x48, 0x83, 0xec, 0x28, 0x89, 0xc1]]);
        const slot = iat('ExitProcess');
        return [...bytes, 0xff, 0x15,
            ...u32(bits === 32 ? slot : slot - (code(bytes.length) + 6))];
    } });

/**
 * A loop over the stack's last dword, hot enough to be translated, whose last turn's `access`
 * lies `past` bytes further up.
 *
 * @param {32 | 64} bits @param {number[]} access @param {number} past
 */
const edge = (bits, access, past)=>programOf(bits, [
    0x31, 0xd2, 0xb9, ...u32(TURNS), //         xor edx, edx; mov ecx, TURNS
    { label: 'turn' },
    0x83, 0xf9, 0x01, { jump: 'jnz', to: 'go' }, // cmp ecx, 1; jne go
    0xba, ...u32(past), //                      mov edx, past
    { label: 'go' },
    0x89, 0x4b, 0xfc, //                        mov [ebx-4], ecx
    ...access,
    0xff, 0xc9, { jump: 'jnz', to: 'turn' }, // dec ecx; jnz turn
    0x8b, 0x43, 0xfc, //                        mov eax, [ebx-4]
]);

const ACCESSES = { 'a read': [0x8b, 0x44, 0x13, 0xfc], // mov eax, [ebx+edx-4]
    'a store': [0x89, 0x4c, 0x13, 0xfc] }; //             mov [ebx+edx-4], ecx

/** @param {import('node:test').TestContext} t @param {Uint8Array} executable @param {object} config */
const exitOf = async(t, executable, config)=>{
    const app = await createApp({ executable, exitNotice: false,
        cork: { config: { worker: false, ...config } } });
    t.after(()=>app.dispose());
    return await app.run({ timeoutMs: 60_000 }) >>> 0;
};

for (const [bits, config, form] of /** @type {[32 | 64, object, string][]} */ ([
    [32, {}, 'in one run'], [32, { flatSpace: false }, 'through the table'],
    [64, {}, 'through the table'], [64, { translate: false }, 'interpreted']]))
{
    for (const [name, access] of Object.entries(ACCESSES)
        .filter(([one])=>form !== 'in one run' || one === 'a store'))
    {
        test(`${bits} bits, ${form}: ${name} of the stack's last bytes is made,`
            + ' one past them faults', { timeout: 120_000 }, async t=>{
            assert.equal(await exitOf(t, edge(bits, access, 0), config), 1);
            for (const past of [1, 2, 4])
            {
                await assert.rejects(exitOf(t, edge(bits, access, past), config),
                    /page fault/, `${past} past`);
            }
        });
    }
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`${bits} bits: the first thread begins a frame below its stack's top`,
        { timeout: 120_000 }, async t=>{
            // mov eax, ebx; sub eax, esp
            const below = await exitOf(t, programOf(bits, [0x89, 0xd8, 0x29, 0xe0]), {});
            assert.ok(below > 0x10000 && below < 0x10800, `${below} bytes below`);
        });
}
