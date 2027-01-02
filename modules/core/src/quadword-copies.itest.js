/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Sixteen bytes copied by two quadword `fild`s and two `fistp`s, as a compiler of its time copied
 * them, with everything between the halves that may take a thread off its code: they come out as
 * they went in, where a double would have rounded them.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { at, widthProgram } from '../../../tools/fixtures/width-program.mjs';
import { createApp } from './app.js';

const ROUNDS = 300;
const VALUES = [0x0123456789abcdefn, -0x7edcba9876543211n];
const bytesOf = (/** @type {bigint} */ value)=>[...new Uint8Array(
    new BigInt64Array([value]).buffer)];

/** @typedef {import('../../../tools/fixtures/width-program.mjs').Writer} Writer */

/** What comes between the loads and the stores. @type {Record<string, (w: Writer) => void>} */
const BETWEEN = {
    'a jump': w=>w.put(0xeb, 0),
    'a call of the host': w=>w.call('GetCurrentThreadId'),
    // Another thread's x87 runs meanwhile.
    'a sleep': w=>w.call('Sleep', [0]),
    'an exception its handler goes on from': w=>w.put(0xcc),
    // mov ecx, 200000; L: dec ecx; jnz L - past a slice.
    'a slice\'s end': w=>w.put(0xb9, 0x40, 0x0d, 3, 0, ...w.long ? [0xff, 0xc9] : [0x49, 0x90],
        0x75, 0xfc),
};

/** @param {32 | 64} bits @param {(w: Writer) => void} between @param {number} rounds */
const program = (bits, between, rounds)=>widthProgram(bits, {
    imports: { 'KERNEL32.dll': ['CreateThread', 'Sleep', 'GetCurrentThreadId', 'ExitProcess',
        'AddVectoredExceptionHandler'] },
    data: { one: bytesOf(VALUES[0]), other: bytesOf(VALUES[1]), to: 8, next: 8,
        left: [rounds & 0xff, rounds >> 8, 0, 0] },
    routines: {
        // fld1; fldpi; faddp; fistp dword [esp-8]; Sleep(0); again.
        worker: { args: 1, body: w=>{
            w.label('again');
            w.put(0xd9, 0xe8, 0xd9, 0xeb, 0xde, 0xc1, 0xdb, 0x5c, 0x24, 0xf8);
            w.call('Sleep', [0]);
            w.jump('jmp', 'again');
        } },
        // Past the breakpoint: the context's EIP or RIP one on; EXCEPTION_CONTINUE_EXECUTION.
        handler: { args: 1, answers: -1, body: w=>(w.long
            ? w.put(0x48, 0x8b, 0x41, 8, 0x48, 0xff, 0x80, 0xf8, 0, 0, 0)
            : w.put(0x8b, 0x44, 0x24, 4, 0x8b, 0x40, 4, 0xff, 0x80, 0xb8, 0, 0, 0)) },
    },
}, w=>{
    w.call('AddVectoredExceptionHandler', [1, at('handler')]);
    w.call('CreateThread', [0, 0, at('worker'), 0, 0, 0]);
    w.label('round');
    for (const from of ['one', 'other'])
    {
        w.address(from);
        w.put(0xdf, 0x28); // fild qword [eax]
    }
    between(w);
    for (const to of ['next', 'to'])
    {
        w.address(to);
        w.put(0xdf, 0x38); // fistp qword [eax]
    }
    for (const [to, offset] of /** @type {[string, number][]} */ ([['to', 0], ['to', 4],
        ['next', 0], ['next', 4]]))
    {
        w.foldWord(to, offset);
    }
    w.add('left', 0xffffffff);
    w.compare('left', 0, 0);
    w.jump('jnz', 'round');
    w.exit();
});

/** The code it ends with where every byte came whole. @param {number} rounds */
function whole(rounds){
    let fold = 0;
    for (let round = 0; round < rounds; round++)
    {
        for (const value of VALUES)
        {
            for (const half of [value, value >> 32n])
            {
                fold = Math.imul(fold, 31) + Number(BigInt.asIntN(32, half)) | 0;
            }
        }
    }
    return fold >>> 0;
}

for (const [name, between] of Object.entries(BETWEEN))
{
    for (const bits of /** @type {const} */ ([32, 64]))
    {
        for (const cores of [1, 2])
        {
            test(`sixteen bytes by the x87 about ${name}, ${bits} bits, ${cores} executors`,
                { timeout: 60_000 }, async()=>{
                    const rounds = name.startsWith('a slice') ? ROUNDS / 10 : ROUNDS;
                    const app = await createApp({ exitNotice: false, cpu: { cores, eager: true },
                        executable: program(bits, between, rounds) });
                    try
                    {
                        assert.equal((await app.run({ timeoutMs: 50_000 })) >>> 0, whole(rounds));
                    }
                    finally
                    {
                        await app.dispose();
                    }
                });
        }
    }
}
