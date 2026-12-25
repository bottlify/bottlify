/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread another one suspends, reads, sets, sends an APC to and at last ends keeps its own
 * registers and stack, on however many executors the threads run. The one asked may stand on
 * the process's own executor, on the asker's, on a third, or be running on one: the program
 * goes round through its threads often enough to meet each of these.
 *
 * Each thread holds a number of its own in EBX and compares it, and its stack pointer, at
 * every turn of its loop, and what its wait answers; the asker compares what GetThreadContext
 * answers with the same.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value @returns {number[]} */
const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];

const THREADS = 3;
/** Enough that a fault met once in a few hundred looks is met in every run of the test. */
const ROUNDS = 200;
/** The exit code while nothing was found wrong. */
const RIGHT = 0x77;
const TAG = 0x51a60000;
/** What a call of the thread's own may have pushed below where its loop stands. */
const CALL_DEPTH = 0x200;
/** Where a CONTEXT has its flags, EBX, ESP and EIP, the groups asked for, and its size. */
const LAYOUT = {
    32: { flags: 0, bx: 0xa4, sp: 0xc4, ip: 0xb8, asked: 0x10007, size: 0x2cc },
    64: { flags: 0x30, bx: 0x90, sp: 0x98, ip: 0xf8, asked: 0x100003, size: 0x4d0 },
};

/** What the program ends with where something was wrong: by who saw it, with the thread. */
const WRONG = { read: 0x100, ran: 0x200, stack: 0x300, noApc: 0x400, answer: 0x500,
    never: 0x600 };

/** @param {32 | 64} bits */
const program = bits=>{
    const layout = LAYOUT[bits];
    const wide = bits === 64 ? [0x48] : [];
    /** Where each label lies, known from the pass before. @type {Record<string, number>} */
    let labels = {};
    const image = {
        bits,
        imports: { 'KERNEL32.dll': ['CreateThread', 'Sleep', 'SleepEx', 'SuspendThread',
            'ResumeThread', 'GetThreadContext', 'SetThreadContext', 'QueueUserAPC',
            'TerminateThread', 'ExitThread', 'ExitProcess'] },
        data: { ctx: new Array(layout.size).fill(0), bad: u32(RIGHT), apcs: u32(0), own: u32(0),
            handle: new Array(8 * THREADS).fill(0), seen: new Array(8 * THREADS).fill(0),
            count: new Array(8 * THREADS).fill(0) },
        codeSize: 0x1800,
    };
    /** @param {any} image */
    const assemble = ({ iat, at, code })=>{
        /** @type {number[]} */
        const bytes = [];
        /** @type {Record<string, number>} */
        const found = {};
        const put = (/** @type {number[]} */ ...more)=>{
            bytes.push(...more);
        };
        const label = (/** @type {string} */ name)=>{
            found[name] = bytes.length;
        };
        const address = (/** @type {string} */ name)=>code(labels[name] ?? 0);
        /**
         * An instruction on memory: absolute in 32 bits, from the instruction's end in 64.
         *
         * @param {number[]} op @param {number} reg @param {number} where @param {number[]} [trail]
         */
        const on = (op, reg, where, trail = [])=>{
            const end = bytes.length + op.length + 5 + trail.length;
            put(...op, reg << 3 | 5, ...u32(bits === 64 ? where - code(end) : where), ...trail);
        };
        /** A jump by its condition's opcode. @param {number[]} op @param {string} to */
        const jump = (op, to)=>put(...op,
            ...u32((labels[to] ?? 0) - (bytes.length + op.length + 4)));
        const [NOT_EQUAL, ABOVE, NOT_ABOVE, EQUAL] = [0x85, 0x87, 0x86, 0x84].map(op=>[0x0f, op]);
        /** An argument: a number, what lies at an address, or the address itself. */
        const of = (/** @type {number} */ where)=>({ of: where });
        const to = (/** @type {number} */ where)=>({ to: where });
        /** @param {string} fn @param {any[]} args */
        const call = (fn, ...args)=>{
            if (bits === 32)
            {
                for (const arg of args.reverse())
                {
                    if (arg.of !== undefined)
                    {
                        on([0xff], 6, arg.of);
                    }
                    else
                    {
                        put(0x68, ...u32(arg.to ?? arg));
                    }
                }
            }
            args.slice(0, bits === 64 ? 4 : 0).forEach((arg, index)=>{
                const [rex, reg] = [[0, 1], [0, 2], [1, 0], [1, 1]][index];
                const where = arg.of ?? arg.to;
                if (where !== undefined)
                {
                    on([0x48 | rex << 2, arg.to === undefined ? 0x8b : 0x8d], reg, where);
                }
                else
                {
                    put(...rex ? [0x41] : [], 0xb8 | reg, ...u32(arg));
                }
            });
            args.slice(4).forEach((arg, index)=>bits === 64
                && put(0x48, 0xc7, 0x44, 0x24, 0x20 + index * 8, ...u32(arg)));
            on([0xff], 2, iat(fn));
        };
        const slot = (/** @type {string} */ name, /** @type {number} */ index)=>at(name) + index * 8;
        const threads = Array.from({ length: THREADS }, (_, index)=>index);
        const ctx = at('ctx');
        const wrong = (/** @type {number} */ what)=>on([0xc7], 0, at('bad'), u32(what));

        put(...bits === 64 ? [0x48, 0x83, 0xec, 0x48] : []); // sub rsp, 72
        for (const index of threads)
        {
            call('CreateThread', 0, 0, to(address(`thread${index}`)), 0, 0, 0);
            on([...wide, 0x89], 0, slot('handle', index));
            label(`starting${index}`);
            call('Sleep', 1);
            on([0x81], 7, slot('count', index), u32(0));
            jump(EQUAL, `starting${index}`);
        }
        for (const gone of threads)
        {
            put(0xbd, ...u32(ROUNDS)); // mov ebp, ROUNDS
            label(`round${gone}`);
            for (const index of threads.slice(gone))
            {
                const handle = of(slot('handle', index));
                call('SuspendThread', handle);
                on([0xc7], 0, ctx + layout.flags, u32(layout.asked));
                call('GetThreadContext', handle, to(ctx));
                // Stopped in the system's code a thread shows the system's registers, as in
                // Windows' own SleepEx: only in the program's are they the program's.
                on([0x8b], 0, ctx + layout.ip); // eax = its EIP
                put(0x2d, ...u32(code(0)), 0x3d, ...u32(image.codeSize)); // less the code's start
                jump(ABOVE, `own${gone}${index}`);
                on([0xff], 0, at('own')); // inc [own]
                on([0x81], 7, ctx + layout.bx, u32(TAG + index));
                jump(EQUAL, `own${gone}${index}`);
                wrong(WRONG.read + index);
                label(`own${gone}${index}`);
                on([...wide, 0x8b], 0, slot('seen', index)); // eax = its loop's stack - ESP
                on([...wide, 0x2b], 0, ctx + layout.sp);
                put(...wide, 0x3d, ...u32(CALL_DEPTH));
                jump(NOT_ABOVE, `stood${gone}${index}`);
                wrong(WRONG.stack + index);
                label(`stood${gone}${index}`);
                call('SetThreadContext', handle, to(ctx));
                call('QueueUserAPC', to(address('apc')), handle, 0);
                call('ResumeThread', handle);
                call('Sleep', index === gone ? 1 : 0);
            }
            put(0xff, 0xcd); // dec ebp
            jump(NOT_EQUAL, `round${gone}`);
            call('TerminateThread', of(slot('handle', gone)), 0);
        }
        on([0x81], 7, at('apcs'), u32(THREADS));
        jump(ABOVE, 'over');
        wrong(WRONG.noApc);
        label('over');
        on([0x81], 7, at('own'), u32(THREADS));
        jump(ABOVE, 'met');
        wrong(WRONG.never);
        label('met');
        call('ExitProcess', of(at('bad')));

        for (const index of threads)
        {
            label(`thread${index}`);
            put(...bits === 64 ? [0x48, 0x83, 0xec, 0x28] : []); // sub rsp, 40
            put(0xbb, ...u32(TAG + index)); // mov ebx, its own
            on([...wide, 0x89], 4, slot('seen', index)); // mov [seen], esp
            label(`turn${index}`);
            on([0xff], 0, slot('count', index)); // inc [count]
            put(0xb9, ...u32(2000 * (index + 1)), 0xff, 0xc9, 0x75, 0xfc); // a while of its own
            put(0x81, 0xfb, ...u32(TAG + index)); // cmp ebx, its own
            jump(NOT_EQUAL, `lost${index}`);
            on([...wide, 0x3b], 4, slot('seen', index)); // cmp esp, [seen]
            jump(NOT_EQUAL, `lost${index}`);
            call('SleepEx', 0, 1);
            put(0x85, 0xc0); // test eax, eax: its answer, 0 or WAIT_IO_COMPLETION
            jump(EQUAL, `turn${index}`);
            put(0x3d, ...u32(0xc0)); // cmp eax, WAIT_IO_COMPLETION
            jump(EQUAL, `turn${index}`);
            wrong(WRONG.answer + index);
            call('ExitThread', 0);
            label(`lost${index}`);
            wrong(WRONG.ran + index);
            call('ExitThread', 0);
        }
        label('apc');
        on([0xff], 0, at('apcs')); // inc [apcs]
        put(...bits === 64 ? [0xc3] : [0xc2, 0x04, 0x00]);
        labels = found;
        return bytes;
    };
    // Twice: the first pass finds the labels, the second jumps to them.
    buildExe({ ...image, code: assemble });
    return buildExe({ ...image, code: assemble });
};

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const cores of [1, 2, 3, 6])
    {
        test('threads suspended, read, set, sent an APC and ended keep their registers,'
            + ` ${bits}-bit, ${cores} executor(s)`, { timeout: 120_000 }, async t=>{
            const app = await createApp({ executable: program(bits), cpu: { cores } });
            t.after(()=>app.dispose());
            const code = await app.run({ timeoutMs: 100_000 });
            assert.equal(code, RIGHT, `0x${code.toString(16)}: ${Object.entries(WRONG)
                .find(([, base])=>base === (code & 0xf00))?.[0]}, thread ${code & 0xff}`);
        });
    }
}

// Turns so short that threads are stopped at every place of the calls they make too.
for (const quantum of [1, 3, 29])
{
    test(`threads stopped anywhere keep their registers, a turn of ${quantum}`,
        { timeout: 120_000 }, async t=>{
            const app = await createApp({ executable: program(32), cpu: { cores: 1 }, quantum });
            t.after(()=>app.dispose());
            const code = await app.run({ timeoutMs: 100_000 });
            assert.equal(code, RIGHT, `0x${code.toString(16)}`);
        });
}
