/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program on stacks it allocated itself, as coroutines and job systems are: through
 * `createApp`, at both widths, the blocks low, in the middle and at the top of its space, in
 * bottles that hold those addresses and in ones that do not, on one executor and on two. What
 * the program adds up and how it ends is the same translated as interpreted.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @typedef {'frames' | 'switches' | 'number'} Kind */

/** @param {number} value @returns {number[]} */
const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];

const BLOCK = 0x100000;
/** How often each does its own, for its code to be translated on the way. */
const TURNS = { frames: 2_000_000, switches: 2_000_000, number: 5_000 };
/** What the program exits with where it was given no block. */
const NO_BLOCK = 99;
const [RESERVE, COMMIT, TOP_DOWN] = [0x2000, 0x1000, 0x100000];

/**
 * The program: esi adds up, ebx counts the turns, [other] is the stack not in use.
 *
 * @param {Kind} kind @param {32 | 64} bits @param {number} place  0 for the space's top
 */
const program = (kind, bits, place)=>buildExe({ bits, codeSize: 0x1000,
    data: { other: new Array(8).fill(0), first: new Array(8).fill(0) },
    imports: { 'KERNEL32.dll': ['VirtualAlloc', 'ExitProcess'] },
    code: ({ iat, at, code })=>{
        const long = bits === 64;
        const W = long ? [0x48] : [];
        /** @type {Record<string, number>} */
        const labels = {};
        const write = ()=>{
            /** @type {number[]} */
            const out = [];
            const put = (/** @type {number[]} */ ...bytes)=>out.push(...bytes);
            const label = (/** @type {string} */ name)=>{
                labels[name] = out.length;
            };
            /** A call or a jump. @param {number[]} op @param {string} to */
            const go = (op, to)=>put(...op, ...u32((labels[to] ?? 0) - out.length - op.length - 4));
            const [CALL, JMP, JZ, JNZ] = [[0xe8], [0xe9], [0x0f, 0x84], [0x0f, 0x85]];
            const api = (/** @type {string} */ name)=>put(0xff, 0x15,
                ...u32(long ? iat(name) - code(out.length + 6) : iat(name)));
            /** eax = VirtualAlloc(address, bytes, type, PAGE_READWRITE), or the end.
             * @param {number} address @param {number} bytes @param {number} type */
            const allocate = (address, bytes, type)=>{
                if (long)
                {
                    put(0x48, 0xb9, ...u32(address), ...u32(address / 2 ** 32), 0xba,
                        ...u32(bytes), 0x41, 0xb8, ...u32(type), 0x41, 0xb9, ...u32(4));
                }
                else
                {
                    put(0x6a, 4, 0x68, ...u32(type), 0x68, ...u32(bytes), 0x68, ...u32(address));
                }
                api('VirtualAlloc');
                put(...W, 0x85, 0xc0);
                go(JZ, 'none');
            };
            const top = place === 0 ? TOP_DOWN : 0;
            // sub esp, 40; mov edi, first; mov [edi], esp; xor esi, esi
            put(...W, 0x83, 0xec, 0x28, 0xbf, ...u32(at('first')), ...W, 0x89, 0x27, 0x31, 0xf6);
            if (kind === 'switches')
            {
                // The other stack as `swap` leaves one: ebp, then where to go on.
                allocate(place && place + 2 * BLOCK, BLOCK, RESERVE | COMMIT | top);
                put(...W, 0x05, ...u32(BLOCK / 2)); //         add eax, half
                put(...W, 0xc7, 0x40, long ? 8 : 4, ...u32(code(labels.second ?? 0)));
                put(0xbf, ...u32(at('other')), ...W, 0x89, 0x07); // mov edi, other; mov [edi], eax
            }
            allocate(place, BLOCK, RESERVE | COMMIT | top);
            put(...W, 0x8d, 0xa0, ...u32(BLOCK - 0x1000)); //  lea esp, [eax + ...]
            put(0xbb, ...u32(TURNS[kind]), 0xb8, ...u32(5)); //      mov ebx, TURNS; mov eax, 5
            label('turn');
            if (kind === 'frames')
            {
                put(0x50); //                                  push eax
                go(CALL, 'f');
                put(0x5a, 0x01, 0xd6); //                      pop edx; add esi, edx
                go(CALL, 'g');
                put(0x01, 0xc6); //                            add esi, eax
            }
            else if (kind === 'switches')
            {
                put(0x83, 0xc6, 0x03); //                      add esi, 3
                go(CALL, 'swap');
            }
            else
            {
                // esp no address for a while: mov ebp, esp; mov esp, 7; mov ecx, 100
                put(...W, 0x89, 0xe5, 0xbc, ...u32(7), 0xb9, ...u32(100));
                label('more');
                put(0x01, 0xe6, 0xff, 0xc9); //                add esi, esp; dec ecx
                go(JNZ, 'more');
                // mov esp, ebp; mov ecx, 900; and that many times push eax; pop edx; dec ecx
                put(...W, 0x89, 0xec, 0xb9, ...u32(900));
                label('push');
                put(0x50, 0x5a, 0xff, 0xc9);
                go(JNZ, 'push');
            }
            put(0xff, 0xcb); //                                dec ebx
            go(JNZ, 'turn');
            put(0x81, 0xe6, ...u32(0x7fffffff)); //            and esi, 0x7fffffff
            label('over');
            if (place >= 2 ** 32)
            {
                // The host answers a call by the low half of rsp: made on the first stack.
                put(0xbf, ...u32(at('first')), 0x48, 0x8b, 0x27); // mov edi, first; mov rsp, [rdi]
            }
            // Aligned as a call wants it, with room for the callee's four arguments.
            put(...W, 0x83, 0xe4, 0xf0, ...W, 0x83, 0xec, 0x20, ...long ? [0x89, 0xf1] : [0x56]);
            api('ExitProcess');
            label('none');
            put(0xbe, ...u32(NO_BLOCK)); //                    mov esi, NO_BLOCK
            go(JMP, 'over');
            label('f'); // push eax; add dword [esp], 3; pop eax; ret
            put(0x50, 0x83, 0x04, 0x24, 0x03, 0x58, 0xc3);
            label('g'); // push ebp; mov ebp, esp; sub esp, 64; mov [ebp - 8], eax
            put(0x55, ...W, 0x89, 0xe5, ...W, 0x83, 0xec, 0x40, 0x89, 0x45, 0xf8);
            go(CALL, 'f');
            put(0x33, 0x45, 0xf8, 0xc9, 0xc3); //              xor eax, [ebp - 8]; leave; ret
            label('swap'); // push ebp; xchg [edi], esp; pop ebp; ret
            put(0x55, ...W, 0x87, 0x27, 0x5d, 0xc3);
            label('second');
            put(0x6b, 0xf6, 0x05, 0xff, 0xc6); //              imul esi, esi, 5; inc esi
            go(CALL, 'swap');
            go(JMP, 'second');
            return out;
        };
        // Once for where the labels are, once with them.
        write();
        return write();
    } });

/**
 * @param {Uint8Array} executable @param {number} megabytes @param {number} cores
 * @param {object} cork
 */
async function run(executable, megabytes, cores, cork){
    const app = await createApp({ executable, exitNotice: false,
        memorySize: megabytes * 2 ** 20, cpu: { cores }, cork: { config: cork } });
    try
    {
        const code = await app.run({ timeoutMs: 60_000, maxTurns: Number.MAX_SAFE_INTEGER });
        const { cork: engine } = /** @type {any} */ (app.diagnostics()
            .find((/** @type {any} */ layer)=>layer.name === 'cpu')).metrics;
        return { code, engine };
    }
    finally
    {
        await app.dispose();
    }
}

/** Where the blocks lie: past a 512 MB bottle, past a 1 GB one, and where the space ends. */
const PLACES = [0x12000000, 0x30000000, 0x60000000, 0];

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const kind of /** @type {const} */ (['frames', 'switches', 'number']))
    {
        test(`a ${bits}-bit program on stacks of its own ends as interpreted: ${kind}`, async()=>{
            // Past 4 GiB too, which only a 64-bit program is given.
            for (const place of bits === 64 ? [...PLACES, 0x102000000] : PLACES)
            {
                const executable = program(kind, bits, place);
                const { code } = await run(executable, 1024, 1, { translate: false });
                assert.notEqual(code, NO_BLOCK, `0x${place.toString(16)}: a block`);
                for (const [megabytes, cores] of [[512, 1], [1024, 1], [2048, 1], [1024, 2]])
                {
                    const { code: translated, engine } = await run(executable, megabytes,
                        cores, {});
                    const told = `0x${place.toString(16)}, ${megabytes} MB, ${cores} executors`;
                    assert.equal(translated, code, told);
                    assert.ok(engine.regions > 0, `${told}: some of it was translated`);
                    // An esp that is a number for so little is no reason to read the table.
                    kind === 'number' && engine.oneRun && [0x12000000, 0x30000000].includes(place)
                        && assert.equal(engine.framesMapped, false, told);
                }
            }
        });
    }
}
