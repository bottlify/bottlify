/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program that leaves callbacks by a jump of its own from the very top of its stack, where a
 * thread that began a frame lower was taken to stand on another's: the callbacks left are
 * forgotten once it stands above them, and its stack pointer is no escape.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { assemble, buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value @returns {number[]} */
const u32 = value=>[
    value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff,
];

const TIMES = 50;
/** Where the loop begins, and the callback, which goes on with the loop. */
const LOOP_AT = 0x100;
const CALLBACK_AT = 0x180;

/**
 * TIMES calls of EnumSystemLocalesA whose callback jumps back into the loop, the stack pointer
 * put 256 bytes below StackBase again: by the first thread, or on a `fiber`'s stack.
 *
 * @param {32 | 64} bits @param {boolean} fiber
 */
const programOf = (bits, fiber)=>buildExe({ bits, codeSize: 0x200,
    imports: { 'KERNEL32.dll': ['EnumSystemLocalesA', 'ExitProcess',
        ...fiber ? ['ConvertThreadToFiber', 'CreateFiber', 'SwitchToFiber'] : []] },
    data: { left: u32(TIMES + 1) },
    code: ({ iat, at, code })=>{
        /** @param {any[]} into @param {number} from @param {string} name */
        const call = (into, from, name)=>{
            into.push(0xff, 0x15, ...u32(bits === 32 ? iat(name)
                : iat(name) - (code(from + into.length) + 6)));
        };
        /** @param {number} from @param {number} to */
        const jump = (from, to)=>[0xe9, ...u32(code(to) - (code(from) + 5))];
        const counter = bits === 32 ? [0x0d, ...u32(at('left'))] : [0x0c, 0x25, ...u32(at('left'))];
        // mov esp, StackBase; sub esp, 256; dec [left]; jnz over
        const loop = [...bits === 32 ? [0x64, 0x8b, 0x25, ...u32(4), 0x81, 0xec, ...u32(0x100)]
            : [0x65, 0x48, 0x8b, 0x24, 0x25, ...u32(8), 0x48, 0x81, 0xec, ...u32(0x100)],
        0xff, ...counter, 0x75, 8];
        loop.push(...bits === 32 ? [0x6a, 0x00] : [0x31, 0xc9]);
        call(loop, LOOP_AT, 'ExitProcess');
        loop.push(...bits === 32 ? [0x6a, 0x02, 0x68, ...u32(code(CALLBACK_AT))]
            : [0xba, ...u32(2), 0xb9, ...u32(code(CALLBACK_AT))]);
        call(loop, LOOP_AT, 'EnumSystemLocalesA');
        loop.push(...jump(LOOP_AT + loop.length, LOOP_AT));
        /** @type {number[]} */
        const main = [];
        if (fiber)
        {
            // ConvertThreadToFiber(0); SwitchToFiber(CreateFiber(0, loop, 0))
            main.push(0x6a, 0x00);
            call(main, 0, 'ConvertThreadToFiber');
            main.push(0x6a, 0x00, 0x68, ...u32(code(LOOP_AT)), 0x6a, 0x00);
            call(main, 0, 'CreateFiber');
            main.push(0x50);
            call(main, 0, 'SwitchToFiber');
        }
        else
        {
            main.push(...jump(0, LOOP_AT));
        }
        const pad = (/** @type {number[]} */ part, /** @type {number} */ to)=>
            [...part, ...new Array(to - part.length).fill(0xcc)];
        return assemble([...pad(main, LOOP_AT), ...pad(loop, CALLBACK_AT - LOOP_AT),
            ...jump(CALLBACK_AT, LOOP_AT)]);
    } });

for (const [bits, fiber] of /** @type {[32 | 64, boolean][]} */ ([
    [32, false], [64, false], [32, true]]))
{
    test(`${bits} bits${fiber ? ', on a fiber' : ''}: ${TIMES} callbacks left by a jump are`
        + ' forgotten, at the very top of the stack too', { timeout: 60_000 }, async t=>{
        const app = await createApp({ executable: programOf(bits, fiber), exitNotice: false });
        t.after(()=>app.dispose());
        assert.equal(await app.run({ timeoutMs: 30_000 }), 0);
        /** @param {string} name */
        const layer = name=>/** @type {any[]} */ (app.diagnostics())
            .find(one=>one.name === name)?.metrics ?? {};
        assert.equal(layer('kernel').stackEscaped, '');
        assert.ok(layer('bridge').deepestCallback > 0 && layer('bridge').deepestCallback <= 2,
            `${layer('bridge').deepestCallback} deep`);
    });
}
