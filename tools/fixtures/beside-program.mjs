/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A main thread whose every frame makes `calls` calls into the host (GetACP) and a
 * `Sleep(wait)`, beside `equals` threads of its priority that only compute, `turns` turns of
 * four instructions each: what a frame, a wait's end and those threads cost one another, for
 * `tools/run/threads-beside.mjs`. Main stops once all of them are done or after `FRAMES` frames,
 * and prints what `besideFigures` reads. With no calls nothing but the frames are counted.
 *
 *     node tools/fixtures/beside-program.mjs OUT.exe [CALLS] [WAIT] [EQUALS] [TURNS]
 *
 * Dev tooling, like `make-pe.mjs`: never imported by a package.
 */

import { writeFileSync } from 'node:fs';
import { isMain } from '../lib/common.mjs';
import { assemble, buildExe } from './make-pe.mjs';

/** Frames whose time is kept. */
export const FRAMES = 4096;
/** Threads beside main at most. */
const EQUALS = 8;
/** What is printed: the clock's rate, the frames, when each thread ended, when each frame did. */
const HEAD = 16;
const BLOCK = HEAD + 8 * EQUALS + 8 * (FRAMES + 1);
const WORKER = 0x200;

/** @param {number} value @returns {number[]} */
const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];

/**
 * @typedef {{ calls: number, wait: number, equals: number, turns: number }} Shape
 * @param {Shape} shape
 */
export function besideProgram({ calls, wait, equals, turns }){
    if (equals < 1 || equals > EQUALS || turns < 1)
    {
        throw new Error(`${equals} threads of ${turns} turns: 1 to ${EQUALS}, of 1 or more`);
    }
    return buildExe({
        imports: { 'KERNEL32.dll': ['CreateThread', 'GetACP', 'Sleep', 'QueryPerformanceCounter',
            'QueryPerformanceFrequency', 'GetStdHandle', 'WriteFile', 'ExitProcess'] },
        // The data on pages of its own: a store beside code is checked against it.
        codeSize: 0x1000,
        data: { block: new Array(BLOCK).fill(0), text: new Array(2 * BLOCK).fill(0),
            done: [0, 0, 0, 0], written: [0, 0, 0, 0] },
        code: ({ iat, at, code })=>{
            const block = at('block');
            const ends = block + HEAD;
            const times = ends + 8 * EQUALS;
            const call = (/** @type {string} */ name)=>[0xff, 0x15, ...u32(iat(name))];
            const main = assemble([
                ...Array.from({ length: equals }, (_, index)=>[
                    0x6a, 0x00, 0x6a, 0x00, 0x68, ...u32(index), 0x68, ...u32(code(WORKER)),
                    0x6a, 0x00, 0x6a, 0x00, ...call('CreateThread')]).flat(),
                0x68, ...u32(block), ...call('QueryPerformanceFrequency'),
                0x68, ...u32(times), ...call('QueryPerformanceCounter'),
                0x31, 0xdb, //                                   xor ebx, ebx: the frames
                { label: 'frame' },
                ...calls === 0 ? [] : [
                    0xbf, ...u32(calls), //                      mov edi, calls
                    { label: 'call' }, ...call('GetACP'),
                    0x4f, { jump: /** @type {const} */ ('jnz'), to: 'call' }], // dec edi
                0x68, ...u32(wait), ...call('Sleep'),
                0x43, //                                         inc ebx
                ...calls === 0 ? [] : [
                    0x8d, 0x04, 0xdd, ...u32(times), //          lea eax, [ebx*8 + times]
                    0x50, ...call('QueryPerformanceCounter'),
                    0x81, 0xfb, ...u32(FRAMES), //               cmp ebx, FRAMES
                    { jump: /** @type {const} */ ('jae'), to: 'out' }],
                0x83, 0x3d, ...u32(at('done')), equals, //       cmp [done], equals
                { jump: 'jb', to: 'frame' },
                { label: 'out' },
                0x89, 0x1d, ...u32(block + 8), //                mov [frames], ebx
                0xbe, ...u32(block), 0xbf, ...u32(at('text')), // mov esi, block; mov edi, text
                0xb9, ...u32(BLOCK), //                          mov ecx, BLOCK
                { label: 'byte' }, //                            two letters a byte, from 'A'
                0x0f, 0xb6, 0x06, 0x89, 0xc2, //                 movzx eax, [esi]; mov edx, eax
                0xc1, 0xe8, 0x04, 0x83, 0xe2, 0x0f, //           shr eax, 4; and edx, 15
                0x04, 0x41, 0x80, 0xc2, 0x41, //                 add al, 'A'; add dl, 'A'
                0x88, 0x07, 0x88, 0x57, 0x01, //                 mov [edi], al; mov [edi+1], dl
                0x46, 0x83, 0xc7, 0x02, 0x49, //                 inc esi; add edi, 2; dec ecx
                { jump: 'jnz', to: 'byte' },
                0x6a, 0x00, 0x68, ...u32(at('written')), 0x68, ...u32(2 * BLOCK),
                0x68, ...u32(at('text')), 0x6a, 0xf5, ...call('GetStdHandle'),
                0x50, ...call('WriteFile'),
                0x6a, 0x00, ...call('ExitProcess'),
            ]);
            const worker = assemble([
                0x8b, 0x74, 0x24, 0x04, //                       mov esi, [esp+4]: the index
                0xb9, ...u32(turns), //                          mov ecx, turns
                { label: 'turn' },
                0x69, 0xc0, ...u32(1103515245), //               imul eax, eax, a
                0x05, ...u32(12345), //                          add eax, c
                0x49, { jump: 'jnz', to: 'turn' }, //            dec ecx
                0x8d, 0x04, 0xf5, ...u32(ends), //               lea eax, [esi*8 + ends]
                0x50, ...call('QueryPerformanceCounter'),
                0xf0, 0xff, 0x05, ...u32(at('done')), //         lock inc [done]
                0x31, 0xc0, 0xc2, 0x04, 0x00, //                 xor eax, eax; ret 4
            ]);
            if (main.length > WORKER)
            {
                throw new Error(`the main thread's code takes ${main.length} bytes`);
            }
            return [...main, ...new Array(WORKER - main.length).fill(0x90), ...worker];
        },
    });
}

/**
 * What the program printed: its frames, each one's ms where they were timed, and the ms until
 * the last computing thread was done, null where one was not.
 *
 * @param {string} text @param {Shape} shape
 */
export function besideFigures(text, { calls, equals }){
    const letters = text.trim();
    if (letters.length !== 2 * BLOCK)
    {
        throw new Error(`the program printed ${letters.length} letters, not ${2 * BLOCK}`);
    }
    const bytes = Uint8Array.from({ length: BLOCK }, (_, at)=>
        (letters.charCodeAt(2 * at) - 65) * 16 + letters.charCodeAt(2 * at + 1) - 65);
    const view = new DataView(bytes.buffer);
    const perMs = Number(view.getBigUint64(0, true)) / 1000;
    const clock = (/** @type {number} */ at)=>Number(view.getBigUint64(at, true)) / perMs;
    const times = HEAD + 8 * EQUALS;
    const frames = view.getUint32(8, true);
    const ended = Array.from({ length: equals }, (_, at)=>clock(HEAD + 8 * at));
    return { frames,
        ms: calls === 0 ? [] : Array.from({ length: frames }, (_, at)=>
            clock(times + 8 * at + 8) - clock(times + 8 * at)),
        doneMs: ended.includes(0) ? null : Math.max(...ended) - clock(times) };
}

if (isMain(import.meta.url))
{
    const [out, calls = '8000', wait = '1', equals = '1', turns = '2450000000'] =
        process.argv.slice(2);
    if (!out)
    {
        console.error('usage: node tools/fixtures/beside-program.mjs OUT.exe [CALLS] [WAIT]'
            + ' [EQUALS] [TURNS]');
        process.exit(2);
    }
    writeFileSync(out, besideProgram({ calls: Number(calls), wait: Number(wait),
        equals: Number(equals), turns: Number(turns) }));
}
