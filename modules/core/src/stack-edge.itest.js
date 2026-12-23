/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The top of the first thread's stack: its last bytes are the program's, and an access that
 * runs past them faults, at both widths, through the frame table and in one run - but for a
 * read and a push in one run, which go untested there. A 64-bit process's thread begins a
 * frame below the top, since the last frame is dear to reach through the table; a 32-bit one's
 * a few hundred bytes below it, as on Windows.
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
/** Where the code of a second thread lies. */
const WORKER_AT = 0x100;

/**
 * Exits with what `body` leaves in eax, run with its thread's StackBase in ebx: by the first
 * thread, or by a `second` one it makes and waits beside.
 *
 * @param {32 | 64} bits
 * @param {any[] | ((call: (at: number, name: string) => number[]) => any[])} body  or what makes
 *     it, given how a call `at` bytes into it is made
 * @param {boolean} [second]
 */
const programOf = (bits, body, second = false)=>buildExe({ bits, codeSize: 0x200,
    imports: { 'KERNEL32.dll': ['ExitProcess', 'CreateThread', 'Sleep', 'VirtualQuery'] },
    code: ({ iat, code })=>{
        /** @param {number[]} bytes @param {number} from @param {string} name */
        const call = (bytes, from, name)=>{
            bytes.push(0xff, 0x15, ...u32(bits === 32 ? iat(name)
                : iat(name) - (code(from + bytes.length) + 6)));
        };
        const from = second ? WORKER_AT : 0;
        const bytes = assemble([...STACK_BASE[bits], ...typeof body === 'function'
            ? body((at, name)=>{
                /** @type {number[]} */
                const made = [];
                call(made, from + STACK_BASE[bits].length + at, name);
                return made;
            }) : body,
        ...bits === 32 ? [0x50] : [0x48, 0x83, 0xec, 0x28, 0x89, 0xc1]]);
        call(bytes, from, 'ExitProcess');
        if (!second)
        {
            return bytes;
        }
        const start = bits === 32
            ? [0x6a, 0, 0x6a, 0, 0x6a, 0, 0x68, ...u32(code(WORKER_AT)), 0x6a, 0, 0x6a, 0]
            // sub rsp, 56; the last two arguments; r9d, edx, ecx 0; mov r8d, worker
            : [0x48, 0x83, 0xec, 0x38, 0x31, 0xc0, 0x48, 0x89, 0x44, 0x24, 0x20,
                0x48, 0x89, 0x44, 0x24, 0x28, 0x45, 0x31, 0xc9, 0x31, 0xd2, 0x31, 0xc9,
                0x41, 0xb8, ...u32(code(WORKER_AT))];
        call(start, 0, 'CreateThread');
        start.push(...bits === 32 ? [0x6a, 0xff] : [0x83, 0xc9, 0xff]);
        call(start, 0, 'Sleep');
        return [...start, ...new Array(WORKER_AT - start.length).fill(0xcc), ...bytes];
    } });

/**
 * What reaches the stack's top at `past` 0, ebx its StackBase and edx `past`: the code, and
 * how far below the top the count it leaves lies.
 *
 * @type {Record<string, (bits: 32 | 64) => { code: number[], left?: number }>}
 */
const ACCESSES = {
    // mov eax, [ebx+edx-4]
    'a read': ()=>({ code: [0x8b, 0x44, 0x13, 0xfc] }),
    // mov [ebx+edx-4], ecx
    'a store': ()=>({ code: [0x89, 0x4c, 0x13, 0xfc] }),
    // movups xmm0, [ebx+edx-16]
    'an SSE read': ()=>({ code: [0x0f, 0x10, 0x44, 0x13, 0xf0] }),
    // movups [ebx+edx-16], xmm1; mov [ebx-4], ecx
    'an SSE store': ()=>({ code: [0x0f, 0x11, 0x4c, 0x13, 0xf0, 0x89, 0x4b, 0xfc] }),
    // mov esi, esp; lea esp, [ebx+edx]; push ecx; mov esp, esi
    'a push': bits=>(bits === 32
        ? { code: [0x89, 0xe6, 0x8d, 0x24, 0x13, 0x51, 0x89, 0xf4] }
        : { code: [0x48, 0x89, 0xe6, 0x48, 0x8d, 0x24, 0x13, 0x51, 0x48, 0x89, 0xf4], left: 8 }),
};

/**
 * A loop over the stack's last dword, hot enough to be translated, whose last turn's access
 * lies `past` bytes further up.
 *
 * @param {32 | 64} bits @param {string} access @param {number} past
 */
const edge = (bits, access, past)=>{
    const { code, left = 4 } = ACCESSES[access](bits);
    return [
        0x31, 0xd2, 0xb9, ...u32(TURNS), //         xor edx, edx; mov ecx, TURNS
        { label: 'turn' },
        0x83, 0xf9, 0x01, { jump: 'jnz', to: 'go' }, // cmp ecx, 1; jne go
        ...bits === 32 ? [0xba, ...u32(past)] //    mov edx, past
            : [0x48, 0xc7, 0xc2, ...u32(past)],
        { label: 'go' },
        0x89, 0x4b, 0xfc, //                        mov [ebx-4], ecx
        ...code,
        0xff, 0xc9, { jump: 'jnz', to: 'turn' }, // dec ecx; jnz turn
        0x8b, 0x43, 0x100 - left, //                mov eax, [ebx-left]
    ];
};

/** @param {import('node:test').TestContext} t @param {Uint8Array} executable @param {object} config */
const exitOf = async(t, executable, config)=>{
    const app = await createApp({ executable, exitNotice: false,
        cork: { config: { worker: false, ...config } } });
    t.after(()=>app.dispose());
    return await app.run({ timeoutMs: 60_000 }) >>> 0;
};

/** In one run a read tests no page of memory never given, nor a store through esp any page:
 * past the top neither faults there (roadmap/decisions.md A79, A285; closed-reads.itest.js). */
const UNTESTED = ['a read', 'an SSE read', 'a push'];

for (const [bits, config, form] of /** @type {[32 | 64, object, string][]} */ ([
    [32, {}, 'in one run'], [32, { flatSpace: false }, 'through the table'],
    [32, { translate: false }, 'interpreted'], [64, {}, 'in one run'],
    [64, { flatSpace: false }, 'through the table'],
    [64, { translate: false }, 'interpreted']]))
{
    for (const access of Object.keys(ACCESSES)
        .filter(one=>form !== 'in one run' || !UNTESTED.includes(one)))
    {
        for (const second of [false, true])
        {
            test(`${bits} bits, ${form}, ${second ? 'a second' : 'the first'} thread: ${access} of`
                + ' the stack\'s last bytes is made, one past them faults', { timeout: 120_000 },
            async t=>{
                for (const past of [0, -1])
                {
                    const app = programOf(bits, edge(bits, access, past), second);
                    const left = await exitOf(t, app, config);
                    assert.ok(past !== 0 || left === 1, `at the top: ${left}`);
                }
                for (const past of [1, 3])
                {
                    await assert.rejects(exitOf(t,
                        programOf(bits, edge(bits, access, past), second), config),
                    /page fault/, `${past} past`);
                }
            });
        }
    }
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    const far = bits === 64 ? 'a frame' : 'a few hundred bytes';
    test(`${bits} bits: the first thread begins ${far} below its stack's top`,
        { timeout: 120_000 }, async t=>{
            // mov eax, ebx; sub eax, esp
            const below = await exitOf(t, programOf(bits, [0x89, 0xd8, 0x29, 0xe0]), {});
            const frame = bits === 64 ? 0x10000 : 0;
            assert.ok(below > frame && below < frame + 0x400, `${below} bytes below`);
        });
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    const wide = bits === 64 ? [0x48] : [];

    if (bits === 64)
    {
        test('64 bits: the frame left above the first thread is its stack\'s and reads as zeros',
            { timeout: 120_000 }, async t=>{
                // xor eax, eax; lea esi, [esp+64]; or eax, [esi]; add esi, 4; cmp esi, ebx; jnz
                const scan = [0x31, 0xc0, ...wide, 0x8d, 0x74, 0x24, 0x40, { label: 'next' },
                    0x0b, 0x06, ...wide, 0x83, 0xc6, 0x04, ...wide, 0x39, 0xde,
                    { jump: 'jnz', to: 'next' }];
                assert.equal(await exitOf(t, programOf(bits, scan), {}), 0);
            });
    }

    test(`${bits} bits: VirtualQuery and the thread block agree on where the stack lies`,
        { timeout: 120_000 }, async t=>{
            // VirtualQuery(StackBase - 1): committed, its end StackBase and its allocation's
            // start StackLimit; whatever differs is left in eax.
            const before = bits === 32
                // sub esp, 64; mov esi, esp; push 28; push esi; lea eax, [ebx-1]; push eax
                ? [0x83, 0xec, 0x40, 0x89, 0xe6, 0x6a, 0x1c, 0x56, 0x8d, 0x43, 0xff, 0x50]
                // sub rsp, 120; lea rsi, [rsp+48]; lea rcx, [rbx-1]; mov rdx, rsi; mov r8d, 48
                : [0x48, 0x83, 0xec, 0x78, 0x48, 0x8d, 0x74, 0x24, 0x30, 0x48, 0x8d, 0x4b, 0xff,
                    0x48, 0x89, 0xf2, 0x41, 0xb8, 48, 0, 0, 0];
            const after = bits === 32
                // eax = State ^ MEM_COMMIT; ecx = BaseAddress + RegionSize - StackBase;
                // ecx = AllocationBase - StackLimit
                ? [0x8b, 0x46, 0x10, 0x35, ...u32(0x1000), 0x8b, 0x0e, 0x03, 0x4e, 0x0c,
                    0x29, 0xd9, 0x09, 0xc8, 0x8b, 0x4e, 0x04, 0x64, 0x2b, 0x0d, ...u32(8),
                    0x09, 0xc8]
                : [0x8b, 0x46, 0x20, 0x35, ...u32(0x1000), 0x48, 0x8b, 0x0e, 0x48, 0x03, 0x4e,
                    0x18, 0x48, 0x29, 0xd9, 0x09, 0xc8, 0x48, 0x8b, 0x4e, 0x08, 0x65, 0x48,
                    0x2b, 0x0c, 0x25, ...u32(16), 0x09, 0xc8];
            assert.equal(await exitOf(t, programOf(bits,
                call=>[...before, ...call(before.length, 'VirtualQuery'), ...after]), {}), 0);
        });

    test(`${bits} bits: the stack's lowest bytes are the program's, StackLimit's first`,
        { timeout: 120_000 }, async t=>{
            // mov ecx, StackLimit; mov dword [ecx], 7; mov eax, [ecx]
            const limit = bits === 32 ? [0x64, 0x8b, 0x0d, ...u32(8)]
                : [0x65, 0x48, 0x8b, 0x0c, 0x25, ...u32(16)];
            assert.equal(await exitOf(t, programOf(bits,
                [...limit, 0xc7, 0x01, ...u32(7), 0x8b, 0x01]), {}), 7);
        });

    for (const reserve of [0x10000, 0x20000, 0x100000, 0x180000, 0x800000])
    {
        test(`${bits} bits: a stack of ${reserve >> 10} KiB asked for is there below the first`
            + ' thread\'s start', { timeout: 120_000 }, async t=>{
            // mov eax, esp; sub eax, StackLimit
            const exe = programOf(bits, [...wide, 0x89, 0xe0, ...bits === 32
                ? [0x64, 0x2b, 0x05, ...u32(8)] : [0x65, 0x48, 0x2b, 0x04, 0x25, ...u32(16)]]);
            const view = new DataView(exe.buffer, exe.byteOffset, exe.byteLength);
            view.setUint32(view.getUint32(0x3c, true) + 24 + 72, reserve, true);
            const room = await exitOf(t, exe, {});
            // The first call's own frame lies above the stack pointer.
            assert.ok(room >= reserve - 0x100, `${room} bytes`);
        });
    }
}
