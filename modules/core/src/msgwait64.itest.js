/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A 64-bit program's MsgWaitForMultipleObjects: its handles an array of
 * eight-byte HANDLEs, which the wait that also watches the thread's input
 * copies and passes on with its own event after them. Copied as dwords, the
 * second handle was the first one's upper half and the wait failed.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value @returns {number[]} */
const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];

test('a 64-bit MsgWaitForMultipleObjects that waits finds the second of its handles ended',
    { timeout: 60000 }, async t=>{
        let resultAt = 0;
        const program = buildExe({
            bits: 64, codeSize: 0x100,
            imports: { 'KERNEL32.dll': ['CreateEventA', 'CreateThread', 'Sleep', 'ExitProcess'],
                'USER32.dll': ['MsgWaitForMultipleObjects'] },
            data: { handles: new Array(16).fill(0), result: new Array(4).fill(0x55) },
            code: ({ iat, at, code })=>{
                resultAt = at('result');
                /** @type {number[]} */
                const bytes = [];
                /** @param {number[]} op @param {number} to */
                const rip = (op, to)=>bytes.push(...op,
                    ...u32(to - (code(bytes.length) + op.length + 4)));
                // A thread that ends a moment after it starts: a handle the
                // wait cannot poll, so it waits on kernel32 with the input.
                bytes.push(0xe9, ...u32(0)); //                         jmp main
                const thread = bytes.length;
                bytes.push(0x48, 0x83, 0xec, 0x28, 0xb9, 0xf4, 0x01, 0, 0); // 500 ms
                rip([0xff, 0x15], iat('Sleep'));
                bytes.push(0x31, 0xc0, 0x48, 0x83, 0xc4, 0x28, 0xc3); // return 0
                bytes.splice(1, 4, ...u32(bytes.length - 5));
                bytes.push(0x48, 0x83, 0xec, 0x38); //                 sub rsp, 56
                bytes.push(0x31, 0xc9, 0x31, 0xd2); //                 no security, auto reset
                bytes.push(0x45, 0x31, 0xc0, 0x45, 0x31, 0xc9); //     unsignalled, no name
                rip([0xff, 0x15], iat('CreateEventA'));
                rip([0x48, 0x89, 0x05], at('handles')); //             mov [handles], rax
                bytes.push(0x31, 0xc9, 0x31, 0xd2); //                 no security, default stack
                rip([0x4c, 0x8d, 0x05], code(thread)); //              lea r8, [thread]
                bytes.push(0x45, 0x31, 0xc9); //                       no parameter
                bytes.push(0x48, 0xc7, 0x44, 0x24, 0x20, 0, 0, 0, 0); // runs at once
                bytes.push(0x48, 0xc7, 0x44, 0x24, 0x28, 0, 0, 0, 0); // no id
                rip([0xff, 0x15], iat('CreateThread'));
                rip([0x48, 0x89, 0x05], at('handles') + 8); //         mov [handles + 8], rax
                bytes.push(0xb9, 2, 0, 0, 0); //                       ecx = 2
                rip([0x48, 0x8d, 0x15], at('handles')); //             lea rdx, [handles]
                bytes.push(0x45, 0x31, 0xc0); //                       any, not all
                bytes.push(0x41, 0xb9, 0xff, 0xff, 0xff, 0xff); //     INFINITE
                bytes.push(0xc7, 0x44, 0x24, 0x20, 0xff, 0x04, 0, 0); // QS_ALLINPUT
                rip([0xff, 0x15], iat('MsgWaitForMultipleObjects'));
                rip([0x89, 0x05], at('result')); //                    mov [result], eax
                bytes.push(0x31, 0xc9);
                rip([0xff, 0x15], iat('ExitProcess'));
                return bytes;
            },
        });
        const app = await createApp({ executable: program });
        t.after(()=>app.dispose());
        assert.equal(await app.run({ timeoutMs: 30000 }), 0);
        const result = new DataView(app.debug.read(resultAt, 4).slice().buffer).getUint32(0, true);
        assert.equal(result, 1, 'WAIT_OBJECT_0 + 1: the thread');
    });
