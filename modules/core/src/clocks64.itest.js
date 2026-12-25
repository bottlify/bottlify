/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The clocks of a 64-bit process, through `createApp`: QueryPerformanceCounter
 * and QueryPerformanceFrequency run as guest code there, as they do at 32 bits,
 * rather than as a trap each -- an engine reads the counter millions of times
 * while it loads. Two reads in a row still differ.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';
import { CORK_TSC_MHZ } from './layers/cpu/machine.js';

/** @param {number} value @returns {number[]} */
const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];

test('a 64-bit process reads its performance counter in the guest, each read later',
    { timeout: 60000 }, async t=>{
        const program = buildExe({
            bits: 64, codeSize: 0x100,
            imports: { 'KERNEL32.dll': ['QueryPerformanceCounter', 'QueryPerformanceFrequency',
                'ExitProcess'] },
            code: ({ iat, code })=>{
                /** @type {number[]} */
                const bytes = [];
                /** @param {string} name  a call through its slot */
                const call = name=>{
                    bytes.push(0xff, 0x15, ...u32(iat(name) - (code(bytes.length) + 6)));
                };
                bytes.push(0x48, 0x83, 0xec, 0x48); // sub rsp, 72
                bytes.push(0x48, 0x8d, 0x4c, 0x24, 0x20); // lea rcx, [rsp+32]
                call('QueryPerformanceFrequency');
                bytes.push(0x48, 0x8d, 0x4c, 0x24, 0x28); // lea rcx, [rsp+40]
                call('QueryPerformanceCounter');
                bytes.push(0x48, 0x8d, 0x4c, 0x24, 0x30); // lea rcx, [rsp+48]
                call('QueryPerformanceCounter');
                bytes.push(0x31, 0xc9); // xor ecx, ecx
                // cmp qword [rsp+32], 1e9
                bytes.push(0x48, 0x81, 0x7c, 0x24, 0x20, ...u32(1_000_000_000));
                bytes.push(0x75, 0x02, 0xff, 0xc1); // jne +2; inc ecx
                bytes.push(0x48, 0x8b, 0x44, 0x24, 0x30); // mov rax, [rsp+48]
                bytes.push(0x48, 0x3b, 0x44, 0x24, 0x28); // cmp rax, [rsp+40]
                bytes.push(0x76, 0x03, 0x83, 0xc1, 0x02); // jbe +3; add ecx, 2
                call('ExitProcess');
                return bytes;
            },
        });
        const app = await createApp({ executable: program });
        t.after(()=>app.dispose());
        assert.equal(await app.run({ timeoutMs: 50000 }), 3, 'one gigahertz, and later');
        const calls = JSON.stringify(/** @type {any} */ (app.debug.tables()
            .find((/** @type {any} */ layer)=>layer.name === 'bridge'))?.metrics?.byFunction ?? []);
        assert.doesNotMatch(calls, /QueryPerformance/, 'neither went to the host');
    });

test('a 64-bit process reads timeGetTime and GetTickCount in the guest, off one clock',
    { timeout: 60000 }, async t=>{
        const program = buildExe({
            bits: 64, codeSize: 0x100,
            imports: { 'WINMM.dll': ['timeGetTime'],
                'KERNEL32.dll': ['GetTickCount', 'ExitProcess'] },
            code: ({ iat, code })=>{
                /** @type {number[]} */
                const bytes = [];
                /** @param {string} name  a call through its slot */
                const call = name=>{
                    bytes.push(0xff, 0x15, ...u32(iat(name) - (code(bytes.length) + 6)));
                };
                bytes.push(0x48, 0x83, 0xec, 0x28); // sub rsp, 40
                call('timeGetTime');
                bytes.push(0x89, 0xc3); // mov ebx, eax
                call('GetTickCount');
                bytes.push(0x29, 0xd8); // sub eax, ebx
                bytes.push(0x31, 0xc9); // xor ecx, ecx
                bytes.push(0x3d, ...u32(1000)); // cmp eax, 1000
                bytes.push(0x73, 0x02, 0xff, 0xc1); // jae +2; inc ecx
                call('ExitProcess');
                return bytes;
            },
        });
        const app = await createApp({ executable: program });
        t.after(()=>app.dispose());
        assert.equal(await app.run({ timeoutMs: 50000 }), 1,
            'the second no earlier, within a second');
        const calls = JSON.stringify(/** @type {any} */ (app.debug.tables()
            .find((/** @type {any} */ layer)=>layer.name === 'bridge'))?.metrics?.byFunction ?? []);
        assert.doesNotMatch(calls, /timeGetTime|GetTickCount/, 'neither went to the host');
    });

/** The roads a program reads the time by, in the order it goes round them. */
const ROADS = ['rdtsc', 'QueryPerformanceCounter', 'GetTickCount', 'timeGetTime'];

/**
 * A program that reads the time `rounds` times by each road and brings it to milliseconds. Its
 * exit code counts in a byte for each road how often that one was earlier than the one before.
 *
 * @param {32 | 64} bits @param {number} rounds
 */
const clocksInTurn = (bits, rounds)=>buildExe({
    bits, codeSize: 0x200,
    imports: { 'WINMM.dll': ['timeGetTime'], 'KERNEL32.dll': ['QueryPerformanceCounter',
        'QueryPerformanceFrequency', 'GetTickCount', 'Sleep', 'ExitProcess'] },
    code: ({ iat, code })=>{
        const long = bits === 64;
        /** @type {number[]} */
        const bytes = long ? [0x48, 0x83, 0xec, 0x48] : [0x83, 0xec, 0x40]; // sub rsp, 72
        const call = (/** @type {string} */ name)=>bytes.push(0xff, 0x15,
            ...u32(long ? iat(name) - (code(bytes.length) + 6) : iat(name)));
        /** `name(&[rsp + 0x20])` */
        const into = (/** @type {string} */ name)=>{
            bytes.push(...long ? [0x48, 0x8d, 0x4c, 0x24, 0x20] : [0x8d, 0x44, 0x24, 0x20, 0x50]);
            call(name);
        };
        const given = (/** @type {number} */ value)=>
            bytes.push(long ? 0xb9 : 0x68, ...u32(value));
        const divide = (/** @type {number} */ by)=>
            bytes.push(0xb9, ...u32(by), 0xf7, 0xf1); // mov ecx, by; div ecx
        const counted = [0x8b, 0x44, 0x24, 0x20, 0x8b, 0x54, 0x24, 0x24]; // edx:eax
        into('QueryPerformanceFrequency');
        bytes.push(...counted);
        divide(1000);
        bytes.push(0x89, 0xc5, 0x31, 0xf6, 0x31, 0xdb); // mov ebp, eax; xor esi, esi; xor ebx, ebx
        bytes.push(0xbf, ...u32(rounds)); // mov edi, rounds
        const again = bytes.length;
        for (const [road, name] of ROADS.entries())
        {
            if (name === 'rdtsc')
            {
                bytes.push(0x0f, 0x31);
                divide(CORK_TSC_MHZ * 1000);
            }
            else if (name === 'QueryPerformanceCounter')
            {
                into(name);
                bytes.push(...counted, 0xf7, 0xf5); // div ebp
            }
            else
            {
                call(name);
            }
            bytes.push(0x39, 0xd8, 0x73, 6, // cmp eax, ebx; jae over
                0x81, 0xc6, ...u32(1 << 8 * road), // add esi, the road's one
                0x89, 0xc3); // mov ebx, eax
        }
        // The turn is given up now and then, and the clock moved between two reads.
        bytes.push(0xf7, 0xc7, ...u32(1023), 0x75, 0); // test edi, 1023; jnz over
        const over = bytes.length;
        given(1);
        call('Sleep');
        bytes[over - 1] = bytes.length - over;
        bytes.push(0xff, 0xcf, 0x0f, 0x85); // dec edi; jnz again
        bytes.push(...u32(again - (bytes.length + 4)));
        bytes.push(...long ? [0x89, 0xf1] : [0x56]); // the count
        call('ExitProcess');
        return bytes;
    },
});

test('the time read by four roads in turn never goes back from one to the next',
    { timeout: 120_000 }, async()=>{
        for (const bits of /** @type {const} */ ([32, 64]))
        {
            for (const cores of [1, 3])
            {
                const app = await createApp({ executable: clocksInTurn(bits, 100_000),
                    cpu: { cores } });
                const back = await app.run({ timeoutMs: 50_000 }) >>> 0;
                await app.dispose();
                assert.deepEqual(ROADS.filter((_, road)=>(back >>> 8 * road & 0xff) !== 0), [],
                    `${bits} bits, ${cores} executors: 0x${back.toString(16)}`);
            }
        }
    });
