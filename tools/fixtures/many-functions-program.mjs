/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program whose work is spread over many functions, as a game's is: each frame every one is
 * called once, and from frame `alone` to `until` a second thread, made then, does the same. It
 * takes the frames' times by its own clock and leaves them in a file, nanoseconds, a dword a
 * frame. i386. Dev tooling, never imported by a package.
 */

import { buildExe } from './make-pe.mjs';

/** Where the program leaves its frames' times. */
export const FRAME_TIMES = 'C:\\frames.bin';

const [WORKER, PASS, FUNCTIONS] = [0x200, 0x280, 0x300];
/** The room of a function. */
const ROOM = 48;

/** @param {number} value */
const u32 = value=>[0, 8, 16, 24].map(shift=>value >>> shift & 0xff);

/**
 * @param {{ functions?: number, frames?: number, alone?: number, until?: number,
 *     loops?: number }} [shape]
 *     `loops`: how often each function goes round, about five instructions a time
 */
export function manyFunctionsProgram({ functions = 600, frames = 600, alone = 250,
    until = frames, loops = 1500 } = {})
{
    return buildExe({
        imports: { 'KERNEL32.dll': ['CreateThread', 'CreateEventA', 'SetEvent',
            'WaitForSingleObject', 'QueryPerformanceCounter', 'Sleep', 'CreateFileA', 'WriteFile',
            'ExitProcess'] },
        codeSize: FUNCTIONS + functions * ROOM + 64,
        data: { go: u32(0), done: u32(0), from: [...u32(0), ...u32(0)],
            to: [...u32(0), ...u32(0)], frame: u32(0), file: u32(0), wrote: u32(0),
            name: [...FRAME_TIMES].map(one=>one.charCodeAt(0)).concat(0),
            times: new Array(frames * 4).fill(0) },
        code: ({ iat, at, code })=>{
            /** @type {number[]} */
            const bytes = [];
            const put = (/** @type {(number | number[])[]} */ ...more)=>{
                bytes.push(...more.flat());
            };
            const push = (/** @type {number} */ value)=>[0x68, ...u32(value)];
            const held = (/** @type {string} */ name)=>[0xff, 0x35, ...u32(at(name))];
            /** @param {string} name @param {number[][]} args  pushed in this order */
            const call = (name, ...args)=>[...args.flat(), 0xff, 0x15, ...u32(iat(name))];
            /** `then` in the frames `jump` leaves it to. @param {number} jump @param {number[]} then */
            const from = (jump, then)=>[0x81, 0x3d, ...u32(at('frame')), ...u32(alone), jump,
                then.length, ...then]; // cmp [frame], alone; j.. past
            const [below, other] = [0x72, 0x75];
            /** `then` while the second thread works beside. @param {number[]} then */
            const beside = then=>from(below, [0x81, 0x3d, ...u32(at('frame')), ...u32(until),
                0x73, then.length, ...then]); // cmp [frame], until; jae past
            const pass = ()=>[0xe8, ...u32(PASS - (bytes.length + 5))];
            const fill = (/** @type {number} */ to)=>put(new Array(to - bytes.length).fill(0x90));

            for (const event of ['go', 'done'])
            {
                put(call('CreateEventA', push(0), push(0), push(0), push(0)), 0xa3,
                    u32(at(event)));
            }
            const loop = bytes.length;
            put(from(other, call('CreateThread', push(0), push(0), push(0), push(code(WORKER)),
                push(0), push(0))));
            put(call('QueryPerformanceCounter', push(at('from'))));
            put(beside(call('SetEvent', held('go'))));
            put(pass());
            put(beside(call('WaitForSingleObject', push(0xffffffff), held('done'))));
            put(call('QueryPerformanceCounter', push(at('to'))));
            put(0xa1, u32(at('to')), 0x2b, 0x05, u32(at('from')), // eax = to - from
                0x8b, 0x0d, u32(at('frame')), 0x89, 0x04, 0x8d, u32(at('times')));
            put(call('Sleep', push(2)));
            put(0xff, 0x05, u32(at('frame')), 0x81, 0x3d, u32(at('frame')), u32(frames));
            put(0x0f, 0x82, u32(loop - (bytes.length + 6))); // jb loop
            put(call('CreateFileA', push(0), push(0), push(2), push(0), push(0), push(0x40000000),
                push(at('name'))), 0xa3, u32(at('file')));
            put(call('WriteFile', push(0), push(at('wrote')), push(frames * 4), push(at('times')),
                held('file')), call('ExitProcess', push(0)));

            fill(WORKER);
            put(call('WaitForSingleObject', push(0xffffffff), held('go')));
            put(pass(), call('SetEvent', held('done')));
            put(0xeb, WORKER - (bytes.length + 2) & 0xff);

            fill(PASS); // push esi; esi over the functions; pop esi; ret
            put(0x56, 0xbe, u32(code(FUNCTIONS)));
            const each = bytes.length;
            put(0xff, 0xd6, 0x83, 0xc6, ROOM, 0x81, 0xfe, u32(code(FUNCTIONS + functions * ROOM)));
            put(0x72, each - (bytes.length + 2) & 0xff, 0x5e, 0xc3);

            for (let k = 0; k < functions; k++)
            {
                fill(FUNCTIONS + k * ROOM);
                put(0xb9, u32(loops + k % 7), 0x31, 0xc0); // mov ecx, loops; xor eax, eax
                const round = bytes.length;
                // add eax, k's own; rol eax, 3..7; xor eax, ecx; dec ecx; jnz round
                put(0x05, u32(Math.imul(k, 0x9e3779b1) >>> 0), 0xc1, 0xc0, 3 + k % 5, 0x31, 0xc8,
                    0x49, 0x75);
                put(round - (bytes.length + 1) & 0xff, 0xc3);
            }
            return bytes;
        },
    });
}
