/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A probe stops a program where a value is out of its bounds, or where a range that has to be
 * zeros is not, and says what is known of the place; one that finds all as it has to be changes
 * nothing of what the program does.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';
import { at, held, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const RIGHT = 0x77;
/** @param {number} value */
const u32 = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];

/**
 * Commits a page, writes `dirt` at `where` in it, its length at its start, and goes round the
 * place probed 1000 times with the flags and the registers a probe has to leave.
 *
 * @param {32 | 64} bits @param {number} where @param {number} dirt
 * @param {{ at: number }} out  where the instruction to probe is
 */
const program = (bits, where, dirt, out)=>buildExe({ bits, codeSize: 0x200,
    imports: { 'KERNEL32.dll': ['VirtualAlloc', 'ExitProcess'] },
    code: ({ iat, code })=>{
        const long = bits === 64;
        const w = long ? [0x48] : [];
        /** @type {number[]} */
        const bytes = long ? [0x48, 0x83, 0xec, 0x28] : [];
        const call = (/** @type {string} */ name)=>bytes.push(0xff, 0x15, ...u32(long
            ? iat(name) - (code(bytes.length) + 6) : iat(name)));
        bytes.push(...long ? [0x31, 0xc9, 0xba, ...u32(0x2000), 0x41, 0xb8, ...u32(0x3000), 0x41, 0xb9,
            ...u32(4)] : [0x6a, 4, 0x68, ...u32(0x3000), 0x68, ...u32(0x2000), 0x6a, 0]);
        call('VirtualAlloc');
        bytes.push(...w, 0xc7, 0x40, 24, ...u32(300)); //               mov [eax + 24], 300
        bytes.push(0xc7, 0x80, ...u32(where), ...u32(dirt)); //          mov dword [eax + where], dirt
        bytes.push(0xb9, ...u32(1000), 0xba, ...u32(0x1234), 0xbb, ...u32(0x5678)); // ecx, edx, ebx
        const again = bytes.length;
        bytes.push(0x39, 0xd2); //                                       cmp edx, edx
        out.at = bytes.length;
        bytes.push(0x8d, 0x76, 0x00, 0x8d, 0x7f, 0x02); //               lea esi, [esi+0]; lea edi, [edi+2]
        bytes.push(0x75, 0); //                                          jnz wrong
        const wrong = bytes.length;
        bytes.push(0xff, 0xc9, 0x75, again - (bytes.length + 4) & 255); // dec ecx; jnz again
        bytes.push(0x81, 0xfa, ...u32(0x1234), 0x75, 0); //              cmp edx, 1234h; jnz wrong
        const second = bytes.length;
        bytes.push(0x81, 0xfb, ...u32(0x5678), 0x75, 0); //              cmp ebx, 5678h; jnz wrong
        const third = bytes.length;
        const leave = (/** @type {number} */ value)=>{
            bytes.push(...long ? [0xb9, ...u32(value)] : [0x68, ...u32(value)]);
            call('ExitProcess');
        };
        leave(RIGHT);
        for (const from of [wrong, second, third])
        {
            bytes[from - 1] = bytes.length - from;
        }
        leave(1);
        out.at = code(out.at);
        return bytes;
    } });

for (const bits of /** @type {const} */ ([32, 64]))
{
    const name = bits === 64 ? 'rax' : 'eax';
    const range = { from: `${name}+32`, bytes: `[${name}+24]`, scale: 8, least: 2048 };
    for (const [what, where, dirt, probe, stops] of /** @type {[string, number, number, any, boolean][]} */ ([
        ['zeros', 8, 0, range, false],
        ['zeros with a word in them', 32 + 8 * 75, 0xb2d2, range, true],
        ['zeros with a word past them', 32 + 8 * 300, 0xb2d2, range, false],
        ['zeros and pointers', 32 + 8 * 75, 0x123450, { ...range, low: 0x10000, most: 4064,
            aligned: 4096 }, false],
        ['zeros and a number', 32 + 8 * 299, 0xb2d2, { ...range, low: 0x10000, most: 4064,
            aligned: 4096 }, true],
        ['a range too short', 32 + 8 * 75, 0xb2d2, { ...range, least: 4096 }, false],
        ['a range from nothing', 8, 0, { from: `${bits === 64 ? 'rsi' : 'esi'}+8`, bytes: name,
            least: 2048 }, false],
        ['a range by a register', 32 + 8 * 75, 0xb2d2, { from: `${name}+32`, bytes:
            `${bits === 64 ? 'rcx' : 'ecx'}-8`, scale: 4, least: 2048 }, true],
        ['a pointer', 64, 0x123450, { value: `[${name}+64]` }, false],
        ['no pointer', 64, 0xb2d2, { value: `[${name}+64]` }, true],
        ['a register in bounds', 8, 0, { value: name, align: 4096 }, false],
        ['a register past them', 8, 0, { value: name, high: 0x10000 }, true]]))
    {
        test(`a probe of ${what}, ${bits} bits: ${stops ? 'the program stands, told' : 'nothing'}`,
            { timeout: 60_000 }, async t=>{
                const out = { at: 0 };
                const executable = program(bits, where, dirt, out);
                /** @type {string[]} */
                const said = [];
                const { log } = console;
                console.log = (/** @type {any[]} */ ...args)=>{
                    String(args[0]).startsWith('gc-trace ') ? said.push(String(args[0]).slice(9))
                        : log(...args);
                };
                t.after(()=>{
                    console.log = log;
                });
                const app = await createApp({ executable, imagePath: 'C:\\App\\probed.exe',
                    cork: { config: { hostWrites: 'stacks' } },
                    win32: { memoryReport: { events: true, probes: [{ module: 'PROBED.exe', at: out.at - 0x400000,
                        ...probe }] } } });
                try
                {
                    const ended = app.run({ timeoutMs: stops ? 3000 : 30_000 });
                    if (stops)
                    {
                        await assert.rejects(ended);
                        assert.match(said.join('\n'), /===== end of memory report 1/u);
                        process.env.SHOW && log(said.join('\n'));
                    }
                    else
                    {
                        assert.equal(await ended, RIGHT, said.join('\n'));
                        assert.doesNotMatch(said.join('\n'), /memory report|NOT PLACED/u);
                    }
                    assert.match(said.join('\n'), /^probe: PROBED\.exe/mu);
                }
                finally
                {
                    await app.dispose();
                }
            });
    }
}

/**
 * A managed array of 275 elements with one that is no pointer, a row of numbers, which lie in
 * another place too; the program writes through it with its length in R12 and its number on the
 * stack, no byte of its code changed.
 */
const broken = ()=>buildExe({ bits: 64, codeSize: 0x200,
    imports: { 'KERNEL32.dll': ['VirtualAlloc', 'ExitProcess'] },
    code: ({ iat, code })=>{
        /** @type {number[]} */
        const bytes = [0x48, 0x83, 0xec, 0x38];
        const call = (/** @type {string} */ name)=>bytes.push(0xff, 0x15,
            ...u32(iat(name) - (code(bytes.length) + 6)));
        const store = (/** @type {number} */ at, /** @type {number} */ value)=>
            bytes.push(0xc7, 0x80, ...u32(at), ...u32(value)); //        mov dword [rax + at], value
        bytes.push(0x31, 0xc9, 0xba, ...u32(0x10000), 0x41, 0xb8, ...u32(0x3000), 0x41, 0xb9, ...u32(4));
        call('VirtualAlloc');
        store(0x1000, 0x401000); //                                      its type
        store(0x1018, 275); //                                           its length
        for (const row of [0x1020 + 75 * 8, 0x5104])
        {
            [0xb2d2, 0xb2d4, 0xb2d6].forEach((value, k)=>store(row + 4 * k, k === 1 ? 0 : value));
        }
        bytes.push(0x49, 0xc7, 0xc4, ...u32(275)); //                    mov r12, 275
        bytes.push(0x48, 0x8b, 0x80, ...u32(0x1020 + 75 * 8)); //        mov rax, [rax + its place]
        bytes.push(0x89, 0xc0, 0x48, 0x89, 0x48, 0x10); //               mov eax, eax; mov [rax+16], rcx
        bytes.push(0x31, 0xc9);
        call('ExitProcess');
        return bytes;
    } });

test('a fault with no probe: the array that held the bad pointer is found and told, and where its'
    + ' numbers lie too', { timeout: 60_000 }, async t=>{
    /** @type {string[]} */
    const said = [];
    const { log } = console;
    console.log = (/** @type {any[]} */ ...args)=>{
        String(args[0]).startsWith('gc-trace ') ? said.push(String(args[0]).slice(9)) : log(...args);
    };
    t.after(()=>{
        console.log = log;
    });
    const app = await createApp({ executable: broken(), imagePath: 'C:\\App\\broken.exe',
        win32: { memoryReport: { faults: true, standsIn: 'Broken.exe', array: 'r12' } } });
    try
    {
        await assert.rejects(app.run({ timeoutMs: 3000 }));
        const all = said.join('\n');
        process.env.SHOW && log(all);
        assert.match(all, /an array at 0x[0-9a-f]+1000, 275 elements, the bad one 75, 0x278 from/u);
        assert.match(all, /elements 75\.\.76 not zero: b2d2 b2d6/u);
        assert.match(all, /the row b2d2 elsewhere/u);
        assert.match(all, /the row b2d2 0 b2d6 0 0 0 0 0 elsewhere/u);
        assert.match(all, /===== end of memory report 1/u);
    }
    finally
    {
        await app.dispose();
    }
});

/**
 * A thread holds an address inside an array in RBX, then on its stack alone, then nowhere, a
 * collection made in each; then the main thread writes through the array's bad element.
 */
const dropped = ()=>widthProgram(64, {
    imports: { 'KERNEL32.dll': ['VirtualAlloc', 'CreateThread', 'SuspendThread', 'GetThreadContext',
        'ResumeThread', 'Sleep', 'ExitProcess'] },
    data: { block: 8, thread: 8, step: 8, ctx: 0x4d0 + 16 },
    routines: { holder: { args: 1, body: w=>{
        w.load('block');
        w.put(0x48, 0x8d, 0x98, ...u32(0x1020 + 8 * 40)); //      lea rbx, [rax + element 40]
        w.label('first');
        w.compare('step', 0, 0);
        w.jump('jz', 'first');
        w.put(0x48, 0x89, 0x5c, 0x24, 0x50, 0x31, 0xdb); //       mov [rsp + 50h], rbx; xor ebx, ebx
        w.put(0x31, 0xc0); //                                     xor eax, eax
        w.label('second');
        w.compare('step', 0, 1);
        w.jump('jz', 'second');
        w.put(0x48, 0xc7, 0x44, 0x24, 0x50, ...u32(0)); //        mov qword [rsp + 50h], 0
        w.label('third');
        w.call('Sleep', [0]);
        w.jump('jmp', 'third');
    } } },
}, w=>{
    w.call('VirtualAlloc', [0, 0x10000, 0x3000, 4]);
    w.keep('block');
    for (const [at, value] of [[0x1000, 0x401000], [0x1018, 275], [0x1020 + 75 * 8, 0xb2d2]])
    {
        w.storeThrough('block', at, value);
    }
    w.call('CreateThread', [0, 0, at('holder'), 0, 0, 0]);
    w.keep('thread');
    for (let stop = 0; stop < 3; stop++)
    {
        w.call('Sleep', [20]);
        w.call('SuspendThread', [held('thread')]);
        w.store('ctx', 0x30, 0x10000b);
        w.call('GetThreadContext', [held('thread'), at('ctx')]);
        w.call('ResumeThread', [held('thread')]);
        w.add('step', 1);
    }
    w.put(0x49, 0xc7, 0xc4, ...u32(275)); //                      mov r12, 275
    w.load('block');
    w.put(0x48, 0x8b, 0x80, ...u32(0x1020 + 75 * 8)); //          mov rax, [rax + its place]
    w.put(0x48, 0x89, 0x48, 0x10); //                             mov [rax + 16], rcx
    w.exit();
});

for (const cores of [1, 2])
{
    test(`who held an array at each stop of a collector's is told, executors: ${cores}`,
        { timeout: 60_000 }, async t=>{
            /** @type {string[]} */
            const said = [];
            const { log } = console;
            console.log = (/** @type {any[]} */ ...args)=>{
                String(args[0]).startsWith('gc-trace ') ? said.push(String(args[0]).slice(9))
                    : log(...args);
            };
            t.after(()=>{
                console.log = log;
            });
            const app = await createApp({ executable: dropped(), imagePath: 'C:\\App\\dropped.exe',
                cpu: { cores, eager: true }, win32: { memoryReport: { faults: true, roots: 8,
                    standsIn: 'dropped.exe', array: 'r12' } } });
            try
            {
                await assert.rejects(app.run({ timeoutMs: 4000 }));
                const stops = said.filter(line=>/^ +stop \d/u.test(line) || / stops in all/u.test(line));
                process.env.SHOW && log(stops.join('\n'));
                assert.equal(stops.length, 4, stops.join('\n'));
                const [, third, second, first] = stops;
                assert.match(first, /stop 1 .*thread \d+ rbx=0x[0-9a-f]+ \(\+0x160\)/u);
                assert.match(second, /stop 2 .*thread \d+ \[sp\+0x50\]=0x[0-9a-f]+ \(\+0x160\)/u);
                assert.doesNotMatch(second, /rbx=/u);
                assert.doesNotMatch(third, /\(\+0x160\)/u);
            }
            finally
            {
                await app.dispose();
            }
        });
}
