/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A message handed to the program's own procedure as its call's last act goes on in it
 * (`bridge.goOn`), or, with `driveGuestCalls` off, is a guest call the host waits for. Random
 * programs of messages sent, dispatched and passed on say the same down both roads: what each
 * procedure was handed and in what order, what each call answered, and the caller's registers
 * and stack after it. Among the windows two whose procedures spoil those, one the stack and one
 * EBP, which Windows forgives, one that destroys itself in its procedure, one whose procedure is
 * left by longjmp, two that raise an exception - one goes on after it, one is left from the
 * handler - and one of another thread, whose procedure asks who sent, sends on and replies early.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { callProgram, le } from '../../../tools/fixtures/call-program.mjs';
import { random } from '../../../tools/fixtures/width-program.mjs';

/** @typedef {import('../../../tools/fixtures/call-program.mjs').Writer} Writer */

const WM_USER = 0x400;
const CALLS = 14;
/** Exceptions of the program's own: one its handler goes on after, one it leaves by a jump. */
const [GOES_ON, LEAVES] = [0xe0000001, 0xe0000002];

/** `cell = cell * 31 + ecx`, with what `into` puts in ECX. @param {Writer} p @param {string} cell
 * @param {number[]} into */
const fold = (p, cell, ...into)=>{
    p.bytes.push(...into);
    p.load(0, p.at(cell));
    p.bytes.push(0x51, // push ecx
        0x69, 0x08, 31, 0, 0, 0, // imul ecx, [eax], 31
        0x5a, // pop edx
        0x01, 0xd1, 0x89, 0x08); // add ecx, edx; mov [eax], ecx
};

/** A procedure's end with an answer of its own, whole at 64 bits. @param {Writer} p
 * @param {number} answer @param {boolean} [cdecl] */
const answers = (p, answer, cdecl = false)=>p.bytes.push(...p.long
    ? [0x48, 0x83, 0xc4, 0x28, 0x48, 0xb8, answer, 0, 0, 0, 1, 0, 0, 0, 0xc3]
    : [0xb8, answer, 0, 0, 0, ...cdecl ? [0xc3] : [0xc2, 16, 0]]);

/** What is done only where a variable is not zero yet, or a flag says so. @param {Writer} p
 * @param {number[]} check @param {number} skip  the jump past it @param {() => void} body */
const unless = (p, check, skip, body)=>{
    p.bytes.push(...check, skip, 0);
    const from = p.bytes.length;
    body();
    p.bytes[from - 1] = p.bytes.length - from;
};
const [JZ, JNZ] = [0x74, 0x75];

/** What a procedure was handed, in its order: at 64 bits both halves. @param {Writer} p */
const handed = p=>{
    for (const at of p.long ? [0x38, 0x40, 0x44, 0x48, 0x4c] : [8, 12, 16])
    {
        fold(p, 'order', 0x8b, 0x8c, 0x24, at, 0, 0, 0); // mov ecx, [esp+at]
    }
};

/** A window of a class of its own, its procedure the routine of its name.
 * @param {Writer} p @param {string} name */
const makeWindow = (p, name)=>{
    p.store(p.at('cls') + (p.long ? 8 : 4), p.routine(name));
    p.store(p.at('cls') + (p.long ? 64 : 36), p.at(`${name}.name`));
    p.call('RegisterClassA', p.at('cls'));
    p.call('CreateWindowExA', 0, p.at(`${name}.name`), 0, 0x80000000, 0, 0, 9, 9, 0, 0, 0, 0);
    p.keep(name);
};

/** @param {32 | 64} bits @param {number} seed */
const program = (bits, seed)=>{
    const long = bits === 64;
    const next = random(seed);
    const windows = ['inner', 'outer', 'closer', 'jumper', 'raiser', 'thrower',
        ...long ? [] : ['spoiler', 'framer']];
    const all = [...windows, 'near', 'far'];
    return callProgram({ bits, room: 0x3000,
        imports: { 'USER32.dll': ['RegisterClassA', 'CreateWindowExA', 'SendMessageA',
            'SendMessageW', 'DispatchMessageA', 'CallWindowProcA', 'GetWindowTextLengthA',
            'DestroyWindow', 'InSendMessage', 'ReplyMessage', 'GetMessageA'],
        'KERNEL32.dll': ['CreateThread', 'CreateEventA', 'SetEvent', 'WaitForSingleObject',
            'RaiseException', 'AddVectoredExceptionHandler'],
        'msvcrt.dll': [long ? '_setjmp' : '_setjmp3', 'longjmp'] },
        cells: ['order', 'answered'],
        variables: [...all, 'ready', 'dying'],
        data: { taken: new Array(64).fill(0), jump: new Array(272).fill(0),
            cls: new Array(72).fill(0), message: new Array(64).fill(0),
            ...Object.fromEntries(all.map(name=>[`${name}.name`,
                [...Buffer.from(name), 0]])) },
        routines: {
            inner: { count: 4, then: p=>{
                handed(p);
                answers(p, 5);
            } },
            // Asks the inner window about each message, and answers after it.
            outer: { count: 4, then: p=>{
                handed(p);
                p.call('SendMessageA', { of: 'inner' }, WM_USER + 99, seed, 7);
                fold(p, 'order', 0x89, 0xc1); // mov ecx, eax
                p.call('GetWindowTextLengthA', { of: 'inner' });
                answers(p, 9);
            } },
            closer: { count: 4, then: p=>{
                handed(p);
                // Once: its own end sends it messages too.
                p.store(p.at('dying'), { of: 'closer' });
                p.store(p.at('closer'), 0);
                p.call('DestroyWindow', { of: 'dying' });
                fold(p, 'order', 0x89, 0xc1);
                answers(p, 13);
            } },
            // Left by longjmp once there is where to: not while its window is made.
            jumper: { count: 4, then: p=>{
                handed(p);
                p.load(0, { of: 'jumper' });
                unless(p, [...long ? [0x48] : [], 0x85, 0xc0], JZ, ()=>
                    p.call('longjmp', p.at('jump'), 3));
                answers(p, 15);
            } },
            raiser: { count: 4, then: p=>{
                handed(p);
                p.call('RaiseException', GOES_ON, 0, 0, 0);
                answers(p, 21);
            } },
            thrower: { count: 4, then: p=>{
                handed(p);
                p.load(0, { of: 'thrower' });
                unless(p, [...long ? [0x48] : [], 0x85, 0xc0], JZ, ()=>
                    p.call('RaiseException', LEAVES, 0, 0, 0));
                answers(p, 23);
            } },
            handler: { count: 1, then: p=>{
                // ecx, the exception's code: through the pointers and the record.
                p.bytes.push(...long ? [0x48, 0x8b, 0x4c, 0x24, 0x30, 0x48, 0x8b, 0x09, 0x8b, 0x09]
                    : [0x8b, 0x4c, 0x24, 0x04, 0x8b, 0x09, 0x8b, 0x09]);
                p.bytes.push(0x51, 0x51); // push ecx
                fold(p, 'order');
                p.bytes.push(0x59, 0x59); // pop ecx
                unless(p, [0x81, 0xf9, ...le(LEAVES, 4)], JNZ, ()=>
                    p.call('longjmp', p.at('jump'), 4));
                // The program goes on: or eax, -1; ret
                p.bytes.push(...long ? [0x48, 0x83, 0xc4, 0x28, 0x83, 0xc8, 0xff, 0xc3]
                    : [0x83, 0xc8, 0xff, 0xc2, 4, 0]);
            } },
            near: { count: 4, then: p=>{
                handed(p);
                p.call('InSendMessage');
                fold(p, 'order', 0x89, 0xc1);
                answers(p, 17);
            } },
            // Nothing is folded once it replied: the sender goes on beside it.
            far: { count: 4, then: p=>{
                handed(p);
                p.call('InSendMessage');
                fold(p, 'order', 0x89, 0xc1);
                p.call('SendMessageA', { of: 'near' }, WM_USER + 98, 3, seed);
                fold(p, 'order', 0x89, 0xc1);
                p.call('ReplyMessage', 77);
                answers(p, 19);
            } },
            thread: { count: 1, then: p=>{
                makeWindow(p, 'near');
                makeWindow(p, 'far');
                p.call('SetEvent', { of: 'ready' });
                const loop = p.bytes.length;
                p.call('GetMessageA', p.at('taken'), 0, 0, 0);
                p.call('DispatchMessageA', p.at('taken'));
                p.bytes.push(0xe9);
                p.bytes.push(...le(loop - p.bytes.length - 4, 4)); // jmp loop
            } },
            // Its stack is right, and EBP is not: the other way about from the next.
            framer: { count: 4, then: p=>{
                handed(p);
                p.bytes.push(0x31, 0xed, 0x31, 0xdb); // xor ebp, ebp; xor ebx, ebx
                answers(p, 25);
            } },
            // Leaves its arguments and spoils what it should have kept.
            spoiler: { count: 4, then: p=>{
                handed(p);
                p.bytes.push(0x31, 0xdb, 0x31, 0xf6, 0x31, 0xff); // xor ebx, esi, edi
                answers(p, 11, true);
            } },
        },
        main: p=>{
            p.call('AddVectoredExceptionHandler', 1, p.routine('handler'));
            for (const name of windows)
            {
                makeWindow(p, name);
            }
            p.call('CreateEventA', 0, 0, 0, 0);
            p.keep('ready');
            p.call('CreateThread', 0, 0, p.routine('thread'), 0, 0, 0);
            p.call('WaitForSingleObject', { of: 'ready' }, 0xffffffff);
            // ebp the stack, ebx, esi and edi numbers of the program's own.
            p.bytes.push(...long ? [0x48] : [], 0x89, 0xe5, 0xbb, 1, 2, 3, 4, 0xbe, 5, 6, 7, 8,
                0xbf, 9, 10, 11, 12);
            for (let call = 0; call < CALLS; call++)
            {
                // A window of another thread is sent to, its procedure not called from here.
                const kind = next(4);
                const to = kind < 2 ? windows[next(windows.length)] : all[next(all.length)];
                const message = WM_USER + next(90);
                const [w, l] = [0, 0].map(()=>[next(1000), 0xffffffff, 0x80000000,
                    p.parameter(next(1000))][next(4)]);
                if (long)
                {
                    // No frame to unwind to: the jump alone.
                    p.call('_setjmp', p.at('jump'), 0);
                }
                else
                {
                    p.call('_setjmp3', p.at('jump'), 0);
                    p.bytes.push(0x83, 0xc4, 8); // add esp, 8: a C call's arguments
                }
                // test eax, eax; jnz past the call
                p.bytes.push(0x85, 0xc0, 0x0f, 0x85, 0, 0, 0, 0);
                const from = p.bytes.length;
                if (kind === 0)
                {
                    const width = bits / 8;
                    p.store(p.at('message'), { of: to });
                    p.store(p.at('message') + width, message, 4);
                    p.store(p.at('message') + 2 * width, w);
                    p.store(p.at('message') + 3 * width, l);
                    p.call('DispatchMessageA', p.at('message'));
                }
                else if (kind === 1)
                {
                    p.call('CallWindowProcA', p.routine(to), { of: to }, message, w, l);
                }
                else
                {
                    p.call(kind === 2 ? 'SendMessageA' : 'SendMessageW', { of: to }, message,
                        w, l);
                }
                p.bytes.splice(from - 4, 4, ...le(p.bytes.length - from, 4));
                p.bytes.push(...long ? [0x50, 0x50] : [0x50]); // push eax
                fold(p, 'answered', 0x89, 0xc1); // mov ecx, eax
                p.bytes.push(...long ? [0x58, 0x58] : [0x58]);
                if (long)
                {
                    // rax's high half
                    fold(p, 'answered', 0x48, 0x89, 0xc1, 0x48, 0xc1, 0xe9, 0x20);
                }
                fold(p, 'answered', 0x89, 0xe9, 0x29, 0xe1); // mov ecx, ebp; sub ecx, esp
                for (const register of [0xd9, 0xf1, 0xf9]) // mov ecx, ebx; esi; edi
                {
                    fold(p, 'answered', 0x89, register);
                }
            }
        } });
};

/** @param {Uint8Array} executable @param {boolean} driveGuestCalls */
const ran = async(executable, driveGuestCalls)=>{
    const app = await createApp({ executable, driveGuestCalls });
    try
    {
        const code = await app.run({ timeoutMs: 60_000 });
        const { metrics } = /** @type {any} */ (app.diagnostics().find(
            (/** @type {any} */ one)=>one.name === 'bridge'));
        return { code: code >>> 0, waited: metrics.suspendedBy, gone: metrics.goneOn };
    }
    finally
    {
        await app.dispose();
    }
};

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`messages go on in a ${bits}-bit program's procedures as they would be waited for`,
        { timeout: 240_000 }, async()=>{
            const codes = new Set();
            for (let seed = 1; seed <= 16; seed++)
            {
                const executable = program(bits, seed);
                const [on, waited] = [await ran(executable, true), await ran(executable, false)];
                assert.equal(on.code, waited.code, `seed ${seed}`);
                assert.equal(waited.gone, 0, 'the road that waits');
                assert.ok(on.gone >= CALLS / 3, `${on.gone} calls went on`);
                codes.add(on.code);
            }
            assert.ok(codes.size > 13, 'each program says something of its own');
        });
}
