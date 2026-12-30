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
 * and stack after it - after a procedure that spoils them too, which Windows forgives.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { callProgram } from '../../../tools/fixtures/call-program.mjs';
import { random } from '../../../tools/fixtures/width-program.mjs';

/** @typedef {import('../../../tools/fixtures/call-program.mjs').Writer} Writer */

const WM_USER = 0x400;
const CALLS = 14;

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

/** What a procedure was handed, in its order: at 64 bits both halves. @param {Writer} p */
const handed = p=>{
    for (const at of p.long ? [0x38, 0x40, 0x44, 0x48, 0x4c] : [8, 12, 16])
    {
        fold(p, 'order', 0x8b, 0x8c, 0x24, at, 0, 0, 0); // mov ecx, [esp+at]
    }
};

/** @param {32 | 64} bits @param {number} seed */
const program = (bits, seed)=>{
    const long = bits === 64;
    const next = random(seed);
    const windows = ['inner', 'outer', ...long ? [] : ['spoiler']];
    return callProgram({ bits, room: 0x2000,
        imports: { 'USER32.dll': ['RegisterClassA', 'CreateWindowExA', 'SendMessageA',
            'SendMessageW', 'DispatchMessageA', 'CallWindowProcA', 'GetWindowTextLengthA'] },
        cells: ['order', 'answered'],
        variables: windows,
        data: { cls: new Array(72).fill(0), message: new Array(64).fill(0),
            ...Object.fromEntries(windows.map(name=>[`${name}.name`,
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
            // Leaves its arguments and spoils what it should have kept.
            spoiler: { count: 4, then: p=>{
                handed(p);
                p.bytes.push(0x31, 0xdb, 0x31, 0xf6, 0x31, 0xff); // xor ebx, esi, edi
                answers(p, 11, true);
            } },
        },
        main: p=>{
            for (const name of windows)
            {
                p.store(p.at('cls') + (long ? 8 : 4), p.routine(name));
                p.store(p.at('cls') + (long ? 64 : 36), p.at(`${name}.name`));
                p.call('RegisterClassA', p.at('cls'));
                p.call('CreateWindowExA', 0, p.at(`${name}.name`), 0, 0x80000000, 0, 0, 9, 9,
                    0, 0, 0, 0);
                p.keep(name);
            }
            // ebp the stack, ebx, esi and edi numbers of the program's own.
            p.bytes.push(...long ? [0x48] : [], 0x89, 0xe5, 0xbb, 1, 2, 3, 4, 0xbe, 5, 6, 7, 8,
                0xbf, 9, 10, 11, 12);
            for (let call = 0; call < CALLS; call++)
            {
                const to = windows[next(windows.length)];
                const message = WM_USER + next(90);
                const [w, l] = [0, 0].map(()=>[next(1000), 0xffffffff, 0x80000000,
                    p.parameter(next(1000))][next(4)]);
                const kind = next(4);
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
                    p.call(kind === 2 ? 'SendMessageA' : 'SendMessageW', { of: to }, message, w, l);
                }
                p.bytes.push(...long ? [0x50, 0x50] : [0x50]); // push eax
                fold(p, 'answered', 0x89, 0xc1); // mov ecx, eax
                p.bytes.push(...long ? [0x58, 0x58] : [0x58]);
                if (long)
                {
                    fold(p, 'answered', 0x48, 0x89, 0xc1, 0x48, 0xc1, 0xe9, 0x20); // rax's high half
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
            for (let seed = 1; seed <= 8; seed++)
            {
                const executable = program(bits, seed);
                const [on, waited] = [await ran(executable, true), await ran(executable, false)];
                assert.equal(on.code, waited.code, `seed ${seed}`);
                assert.equal(waited.gone, 0, 'the road that waits');
                assert.ok(on.gone >= CALLS / 2, `${on.gone} calls went on`);
                codes.add(on.code);
            }
            assert.ok(codes.size > 6, 'each program says something of its own');
        });
}
