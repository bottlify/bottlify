/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApp } from '../../modules/core/src/app.js';
import { openStretch, packStretch }
    from '../../modules/core/src/layers/cpu/internal/stretch.js';
import { buildExe } from '../fixtures/make-pe.mjs';
import { functionOf } from './stretch-function.mjs';
import { stretchHost } from './stretch-host.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url)).replace(/[\\/]$/, '');
const BASE = 0x400000;
/** Where the image's code begins. */
const CODE = BASE + 0x1000;
/** Where the functions lie in the code: one that adds, one that calls the system, one no code
 * calls, and one that faults where it is called again over what it wrote. */
const [ADDS, ASKS, UNUSED, SPOILS] = [0x200, 0x240, 0x280, 0x2c0];
/** Enough for the stretch to begin and end within the run: both wait for a turn's end. */
const ROUNDS = 40_000;
const LEFT = 0x1234;
/** Instructions of a call of ADDS: ten turns of three, two of SSE, the return. */
const ADDED = 33;

/** @param {number} value @returns {number[]} */
const u32 = value=>[...new Uint8Array(Uint32Array.of(value).buffer)];

/** A program that calls each of them ROUNDS times, after a call of the system's.
 * @param {32 | 64} bits */
const program = bits=>{
    /** Where the data lies, told as the image is laid out. */
    const where = { counter: 0 };
    const executable = buildExe({ bits, imageBase: BASE, codeSize: 0x1000,
        imports: { 'KERNEL32.dll': ['GetACP', 'ExitProcess'] },
        data: { counter: new Array(16).fill(0) },
        code: ({ iat, at, code })=>{
            where.counter = at('counter');
            /** @type {number[]} */
            const bytes = [];
            const system = (/** @type {string} */ name)=>bytes.push(0xff, 0x15,
                ...u32(bits === 64 ? iat(name) - code(bytes.length + 6) : iat(name)));
            const call = (/** @type {number} */ to)=>bytes.push(0xe8,
                ...u32(to - (bytes.length + 5)));
            bits === 64 && bytes.push(0x48, 0x83, 0xec, 0x28); // sub rsp, 28h
            bytes.push(0xbb, ...u32(at('counter')), 0xbe, ...u32(ROUNDS)); // mov ebx; mov esi
            const again = bytes.length;
            system('GetACP');
            bytes.push(0xb9, ...u32(LEFT), 0x66, 0x0f, 0x6e, 0xc9); // mov ecx; movd xmm1, ecx
            bytes.push(0xb9, ...u32(10));
            call(ADDS);
            call(ASKS);
            bytes.push(0x89, 0xdf, 0xc7, 0x47, 0x08, ...u32(0)); // mov edi, ebx; mov [edi+8], 0
            call(SPOILS);
            bytes.push(0xff, 0xce, 0x0f, 0x85, ...u32(again - (bytes.length + 8))); // dec; jnz
            bytes.push(...bits === 64 ? [0x31, 0xc9] : [0x6a, 0x00]);
            system('ExitProcess');
            const put = (/** @type {number} */ offset, /** @type {number[]} */ of)=>{
                bytes.push(...new Array(offset - bytes.length).fill(0xcc), ...of);
            };
            // add [ebx], ecx; dec ecx; jnz; movd [ebx+4], xmm1; pxor xmm1, xmm1; ret
            put(ADDS, [0x01, 0x0b, 0xff, 0xc9, 0x75, 0xfa, 0x66, 0x0f, 0x7e, 0x4b, 0x04,
                0x66, 0x0f, 0xef, 0xc9, 0xc3]);
            bytes.push(...new Array(ASKS - bytes.length).fill(0xcc));
            bits === 64 && bytes.push(0x48, 0x83, 0xec, 0x28);
            system('GetACP');
            bytes.push(...bits === 64 ? [0x48, 0x83, 0xc4, 0x28, 0xc3] : [0xc3]);
            put(UNUSED, [0xc3]);
            // cmp dword [edi+8], 0; jnz; inc dword [edi+8]; ret; and past it a load from 0
            put(SPOILS, [0x83, 0x7f, 0x08, 0x00, 0x75, 0x04, 0xff, 0x47, 0x08, 0xc3,
                0x31, 0xc0, 0x8b, 0x00, 0xc3]);
            return bytes;
        } });
    return { executable, where };
};

/** @param {32 | 64} bits */
async function recorded(bits){
    const { executable, where } = program(bits);
    const app = await createApp({ executable, exitNotice: false,
        cpu: { cores: 1, stretch: true }, cork: { config: { clock: 'virtual' } } });
    const asked = app.debug.stretch({ from: 1000, instructions: 5e4, proof: 0 });
    await app.run({ maxTurns: Number.MAX_SAFE_INTEGER });
    // Before the answer is waited for: a run that ended first says so only then.
    const [{ record }] = await Promise.all([asked, app.dispose()]);
    return { bytes: new Uint8Array(Buffer.concat(packStretch(record))), ...where };
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`a function of a ${bits}-bit stretch is called alone as often as asked, each time with the`
        + ' registers it had, and what it wrote is put back', async()=>{
        const { bytes, counter } = await recorded(bits);
        for (const cork of [{}, { translate: false }])
        {
            const record = openStretch(bytes.slice());
            const { host } = await stretchHost(ROOT, record, cork);
            const word = (/** @type {number} */ at)=>new DataView(
                host.readPhysical(counter + at, 4).slice().buffer).getUint32(0, true);
            const one = functionOf(host, record, { entry: CODE + ADDS, from: 7 });
            assert.ok(one.crossing >= 7, `${one.crossing}`);
            assert.equal(one.instructions, ADDED);
            // The counter's, and the stack's with the return address.
            assert.equal(one.pages, 2);
            const was = word(0);
            assert.ok(was > 0 && was % 55 === 0, `${was}`);
            for (const times of [1, 1000, 100_000])
            {
                assert.equal(one.call(times).instructions, times * ADDED);
                assert.equal(word(0), was + times * 55);
                assert.equal(word(4), LEFT);
                one.restore();
                assert.equal(word(0), was);
            }
        }
    });

    test(`a function of a ${bits}-bit stretch that calls the system, is never entered or cannot be`
        + ' called twice is said to be not measured, and why', async()=>{
        const { bytes } = await recorded(bits);
        const asked = async(/** @type {number} */ offset, times = 1, from = 1)=>{
            const record = openStretch(bytes.slice());
            const { host } = await stretchHost(ROOT, record, {});
            return functionOf(host, record, { entry: CODE + offset, from }).call(times);
        };
        await assert.rejects(asked(ASKS), /not measured: .* it calls the system at 0x/);
        assert.equal((await asked(SPOILS)).instructions, 4);
        await assert.rejects(asked(SPOILS, 2), /not measured: .* it faults at 0x\w+ for 0x0/);
        await assert.rejects(asked(UNUSED), /not measured: .* is not entered past crossing 1/);
        await assert.rejects(asked(ADDS, 1, 1e9), /is not entered past crossing 1000000000/);
    });
}
