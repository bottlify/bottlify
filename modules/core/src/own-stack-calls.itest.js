/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Calls a program makes on a stack it allocated itself, as fibers and job
 * systems do: one answered at once, one that parks the thread and resumes it,
 * one that calls the program back, and the one that ends it. At both widths,
 * a 64-bit program's past 4 GiB too, where no dword names a stack.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value @returns {number[]} */
const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];
/** @param {number} value */
const u64 = value=>[...u32(value), ...u32(Math.floor(value / 2 ** 32))];

const BLOCK = 0x100000;
const [RESERVE_COMMIT, TOP_DOWN] = [0x3000, 0x100000];
const READ_WRITE = 4;
/** What the program exits with where it was given no block. */
const NO_BLOCK = 99;

/**
 * The program: ebx keeps the stack pointer its calls are made with, esi counts
 * those that left it alone, [seen] what its callback found of the stack.
 *
 * @param {32 | 64} bits @param {number} place  0 for the space's top
 */
const program = (bits, place)=>buildExe({ bits, codeSize: 0x400,
    data: { seen: new Array(8).fill(0) },
    imports: { 'KERNEL32.dll': ['VirtualAlloc', 'Sleep', 'GetTickCount', 'EnumSystemLocalesA',
        'ExitProcess'] },
    code: ({ iat, at, code })=>{
        const long = bits === 64;
        const W = long ? [0x48] : [];
        /** @type {Record<string, number>} */
        const labels = {};
        const write = ()=>{
            /** @type {number[]} */
            const out = [];
            const put = (/** @type {number[]} */ ...bytes)=>out.push(...bytes);
            const api = (/** @type {string} */ name)=>put(0xff, 0x15,
                ...u32(long ? iat(name) - code(out.length + 6) : iat(name)));
            /** The call, then esi one more where the stack pointer is what it was.
             * @param {string} name @param {number[]} args  dwords */
            const call = (name, ...args)=>{
                const registers = [[0xb9], [0xba], [0x41, 0xb8], [0x41, 0xb9]];
                if (long)
                {
                    args.forEach((value, index)=>put(...registers[index], ...u32(value)));
                }
                else
                {
                    [...args].reverse().forEach(value=>put(0x68, ...u32(value)));
                }
                api(name);
                // cmp esp, ebx; jne past; inc esi
                put(...W, 0x39, 0xdc, 0x75, 0x02, 0xff, 0xc6);
            };
            const type = RESERVE_COMMIT | (place === 0 ? TOP_DOWN : 0);
            put(...W, 0x83, 0xec, 0x28);
            if (long)
            {
                // The address whole: mov rcx, place; mov edx, BLOCK; mov r8d; mov r9d
                put(0x48, 0xb9, ...u64(place), 0xba, ...u32(BLOCK), 0x41, 0xb8,
                    ...u32(type), 0x41, 0xb9, ...u32(READ_WRITE));
            }
            else
            {
                put(0x6a, READ_WRITE, 0x68, ...u32(type), 0x68, ...u32(BLOCK),
                    0x68, ...u32(place));
            }
            api('VirtualAlloc');
            // mov esi, NO_BLOCK; test eax, eax; jz end
            put(0xbe, ...u32(NO_BLOCK), ...W, 0x85, 0xc0, 0x0f, 0x84);
            put(...u32((labels.end ?? 0) - out.length - 4));
            // lea esp, [eax + half]; mov ebx, esp; xor esi, esi
            put(...W, 0x8d, 0xa0, ...u32(BLOCK / 2), ...W, 0x89, 0xe3, 0x31, 0xf6);
            call('GetTickCount');
            call('Sleep', 1);
            call('EnumSystemLocalesA', code(labels.back ?? 0), 1);
            call('Sleep', 1);
            // add esi, [seen]
            put(0x03, 0x34, 0x25, ...u32(at('seen')));
            labels.end = out.length;
            put(...long ? [0x89, 0xf1] : [0x56]);
            api('ExitProcess');
            // The callback: a stack in the block adds 10. mov eax, esp; sub eax, ebx
            // (the caller's own, kept); add eax, BLOCK / 2; cmp eax, BLOCK / 2; ja past
            labels.back = out.length;
            put(...W, 0x89, 0xe0, ...W, 0x29, 0xd8, ...W, 0x05, ...u32(BLOCK / 2),
                ...W, 0x3d, ...u32(BLOCK / 2), 0x77, 0x08);
            // add dword [seen], 10; xor eax, eax; ret
            put(0x83, 0x04, 0x25, ...u32(at('seen')), 10, 0x31, 0xc0,
                ...long ? [0xc3] : [0xc2, 4, 0]);
            return out;
        };
        write();
        return write();
    } });

/** @type {[32 | 64, number][]} */
const PLACES = [[32, 0x12000000], [32, 0x60000000], [32, 0], [64, 0x12000000], [64, 0x60000000],
    [64, 0x102000000], [64, 0x200000000], [64, 0]];

for (const [bits, place] of PLACES)
{
    test(`a ${bits}-bit program's calls on a stack of its own at 0x${place.toString(16)}`,
        { timeout: 60_000 }, async()=>{
            for (const cores of [1, 2])
            {
                const app = await createApp({ executable: program(bits, place), cpu: { cores },
                    exitNotice: false });
                try
                {
                    assert.equal(await app.run({ timeoutMs: 30_000 }), 14,
                        `${cores} executors: four calls and the callback on its stack`);
                }
                finally
                {
                    await app.dispose();
                }
            }
        });
}

/** STATUS_ACCESS_VIOLATION: what a process ends with that nothing handles one in. */
const ACCESS_VIOLATION = 0xc0000005;

/** What the program's filter would end it with, were there a stack to call it on. */
const FILTERED = 5;
/** Where the filter lies in the code. */
const FILTER_AT = 0x180;

/**
 * A program that pushes on past the memory of a stack it reserved whole and committed the top
 * of, with no stack left to tell of the fault on: not even the `filter` it may have set.
 *
 * @param {32 | 64} bits @param {number} place @param {boolean} filter
 */
const pushing = (bits, place, filter)=>buildExe({ bits, codeSize: 0x200,
    imports: { 'KERNEL32.dll': ['VirtualAlloc', 'SetUnhandledExceptionFilter', 'ExitProcess'] },
    code: ({ iat, code })=>{
        const long = bits === 64;
        const W = long ? [0x48] : [];
        const RESERVE = 0x2000;
        const COMMIT = 0x1000;
        const TOP = 0x10000;
        /** @type {number[]} */
        const out = [...W, 0x83, 0xec, 0x28];
        const call = (/** @type {string} */ name)=>out.push(0xff, 0x15,
            ...u32(long ? iat(name) - code(out.length + 6) : iat(name)));
        /** @param {number} at @param {number} bytes @param {number} type */
        const allocate = (at, bytes, type)=>{
            out.push(...long ? [0x48, 0xb9, ...u64(at), 0xba, ...u32(bytes), 0x41, 0xb8,
                ...u32(type), 0x41, 0xb9, ...u32(READ_WRITE)]
                : [0x6a, READ_WRITE, 0x68, ...u32(type), 0x68, ...u32(bytes), 0x68, ...u32(at)]);
            call('VirtualAlloc');
        };
        if (filter)
        {
            out.push(long ? 0xb9 : 0x68, ...u32(code(FILTER_AT))); // mov ecx, filter; push filter
            call('SetUnhandledExceptionFilter');
        }
        allocate(place, BLOCK, RESERVE);
        allocate(place + BLOCK - TOP, TOP, COMMIT);
        // lea esp, [eax + TOP]; push eax; jmp back to it
        out.push(...W, 0x8d, 0xa0, ...u32(TOP), 0x50, 0xeb, 0xfd);
        out.push(...new Array(FILTER_AT - out.length).fill(0xcc));
        out.push(...long ? [0x48, 0x83, 0xec, 0x28, 0xb9, ...u32(FILTERED)] : [0x6a, FILTERED]);
        call('ExitProcess');
        return out;
    } });

for (const [bits, place] of PLACES.filter(([, at])=>at !== 0))
{
    test(`a ${bits}-bit program pushing past its own stack at 0x${place.toString(16)} ends as`
        + ' one nothing handles the fault of', { timeout: 60_000 }, async()=>{
        for (const [cores, filter] of /** @type {const} */ ([
            [1, false], [1, true], [2, false], [2, true]]))
        {
            const app = await createApp({ executable: pushing(bits, place, filter),
                cpu: { cores }, exitNotice: false });
            try
            {
                const ran = app.run({ timeoutMs: 30_000 });
                if (filter)
                {
                    assert.equal(await ran >>> 0, ACCESS_VIOLATION, `${cores} executors`);
                    continue;
                }
                // A program with no filter ends with its fault reported.
                await assert.rejects(ran, (/** @type {any} */ error)=>{
                    assert.equal(error.reason, 'guest-fault', String(error.message));
                    assert.match(String(error.message), /^page fault at/, `${cores} executors`);
                    return true;
                });
            }
            finally
            {
                await app.dispose();
            }
        }
    });
}
