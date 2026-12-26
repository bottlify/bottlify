/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What VirtualAlloc commits reads zero, whoever had the pages before, and what the program did
 * not give back keeps its bytes: through `createApp`, at both widths, in a bottle whose memory
 * has places of its own and in one read by the frame table, on one thread and on two.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

const MIB = 2 ** 20;
const [COMMIT, RESERVE, DECOMMIT, RELEASE] = [0x1000, 0x2000, 0x4000, 0x8000];
/** @param {number} value @returns {number[]} */
const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];

/**
 * A program that exits with the number of the first thing it found wrong, 0 for none; with two
 * threads the sum of both.
 *
 * @param {32 | 64} bits @param {1 | 2} threads
 */
const program = (bits, threads)=>{
    const PART = 0x80;
    return buildExe({ bits, codeSize: 0x400, imports: { 'KERNEL32.dll': ['VirtualAlloc',
        'VirtualFree', 'CreateThread', 'WaitForSingleObject', 'GetExitCodeThread',
        'ExitProcess'] }, data: { code: u32(0) },
    code: ({ iat, at, code })=>{
        const long = bits === 64;
        const W = long ? [0x48] : [];
        /** @type {number[]} */
        const out = [];
        const put = (/** @type {number[]} */ ...bytes)=>out.push(...bytes);
        const api = (/** @type {string} */ name)=>put(0xff, 0x15,
            ...u32(long ? iat(name) - code(out.length + 6) : iat(name)));
        /** A call of up to four numbers, the first ebx and so many bytes, or none (null).
         * @param {string} name @param {number | null} past @param {number[]} rest */
        const call = (name, past, ...rest)=>{
            if (long)
            {
                put(...past === null ? [0x31, 0xc9] : [0x48, 0x8d, 0x8b, ...u32(past)]);
                const into = [[0xba], [0x41, 0xb8], [0x41, 0xb9]];
                rest.forEach((value, i)=>put(...into[i], ...u32(value)));
            }
            else
            {
                [...rest].reverse().forEach(value=>put(0x68, ...u32(value)));
                put(...past === null ? [0x6a, 0] : [0x8d, 0x83, ...u32(past), 0x50]);
            }
            api(name);
        };
        /** Ends the part with `number` unless the flags say equal. @param {number} number */
        const orEnd = number=>put(0x74, 5 + 5, 0xb8, ...u32(number), 0xe9,
            ...u32(0x380 - out.length - 12));
        /** Every page of [from, to) past ebx: written `value`, or looked at for it.
         * @param {number} from @param {number} to @param {number} value @param {number} [wrong] */
        const pages = (from, to, value, wrong)=>{
            put(...W, 0x8d, 0xbb, ...u32(from), 0xb9, ...u32((to - from) / 0x1000)); // edi, ecx
            const turn = out.length;
            wrong === undefined ? put(0xc7, 0x07, ...u32(value)) : put(0x81, 0x3f, ...u32(value));
            wrong !== undefined && orEnd(wrong);
            put(...W, 0x81, 0xc7, ...u32(0x1000), ...long ? [0xff, 0xc9] : [0x49], 0x0f, 0x85);
            put(...u32(turn - out.length - 4)); //              add edi, 4096; dec ecx; jnz
        };
        if (threads === 1)
        {
            put(...long ? [0x48, 0x83, 0xec, 0x28] : [], 0xe8, ...u32(PART - out.length
                - (long ? 9 : 5)));
        }
        else
        {
            put(0x6a, 0, 0x6a, 0, 0x6a, 0, 0x68, ...u32(code(PART)), 0x6a, 0, 0x6a, 0);
            api('CreateThread');
            put(0x89, 0xc6, 0x6a, 0); //                        esi the thread; its part here too
            put(0xe8, ...u32(PART - out.length - 5), 0x89, 0xc5, 0x6a, 0xff, 0x56);
            api('WaitForSingleObject');
            put(0x68, ...u32(at('code')), 0x56);
            api('GetExitCodeThread');
            put(0x89, 0xe8, 0x03, 0x05, ...u32(at('code'))); // mov eax, ebp; add eax, [code]
        }
        put(...long ? [0x89, 0xc1] : [0x50]);
        api('ExitProcess');
        assert.ok(out.length <= PART);
        put(...new Array(PART - out.length).fill(0xcc));
        // The part: ebx the block.
        put(0x53, 0x57, ...long ? [0x48, 0x83, 0xec, 0x28] : []);
        call('VirtualAlloc', null, MIB, RESERVE | COMMIT, 4);
        put(...W, 0x89, 0xc3);
        pages(0, MIB, 1);
        call('VirtualFree', 0, 0, RELEASE);
        call('VirtualAlloc', threads === 1 ? 0 : null, MIB, RESERVE | COMMIT, 4);
        if (threads === 1)
        {
            put(...W, 0x39, 0xd8); //                           the same place again
            orEnd(2);
        }
        put(...W, 0x89, 0xc3);
        pages(0, MIB, 0, 3);
        pages(0, MIB, 1);
        call('VirtualFree', 0x1000, 0x3000, DECOMMIT); //       pages of a frame that stays
        call('VirtualAlloc', 0x1000, 0x3000, COMMIT, 4);
        pages(0x1000, 0x4000, 0, 4);
        pages(0, 0x1000, 1, 5);
        pages(0x4000, 0x10000, 1, 5);
        call('VirtualFree', 0x18000, 0x20000, DECOMMIT); //     a frame whole, two in part
        call('VirtualAlloc', 0x18000, 0x20000, COMMIT, 4);
        pages(0x18000, 0x38000, 0, 6);
        pages(0x10000, 0x18000, 1, 7);
        pages(0x38000, 0x40000, 1, 7);
        call('VirtualAlloc', 0, MIB, COMMIT, 4); //             committed twice: as it was
        pages(0x40000, MIB, 1, 8);
        put(0x31, 0xc0, 0xe9, ...u32(0x380 - out.length - 7));
        assert.ok(out.length <= 0x380, `${out.length} bytes`);
        put(...new Array(0x380 - out.length).fill(0xcc));
        put(...long ? [0x48, 0x83, 0xc4, 0x28] : [], 0x5f, 0x5b, ...long ? [0xc3]
            : threads === 1 ? [0xc3] : [0xc2, 4, 0]);
        return out;
    } });
};

for (const { bits, threads, flat } of /** @type {const} */ ([
    { bits: 32, threads: 1, flat: true }, { bits: 32, threads: 1, flat: false },
    { bits: 32, threads: 2, flat: true }, { bits: 32, threads: 2, flat: false },
    { bits: 64, threads: 1, flat: false }]))
{
    test(`what VirtualAlloc commits reads zero and the rest is kept: ${bits} bits, threads ${
        threads}, ${flat ? 'places of its own' : 'the frame table'}`, async t=>{
        const app = await createApp({ executable: program(bits, threads), pageFile: false,
            memorySize: 512 * MIB, cpu: { cores: threads },
            cork: { config: { flatSpace: flat } } });
        t.after(()=>app.dispose());
        assert.equal(await app.run({ timeoutMs: 60_000 }), 0, 'the first thing found wrong');
    });
}
