/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread started by the universal runtime holds the library its routine lies in: a program that
 * lets go of the library while the thread runs its code unloads it when the thread ends, not
 * under it (Wine's ucrtbase:thread).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { at, held, widthProgram } from '../../../tools/fixtures/width-program.mjs';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

const [ANSWER, EINVAL, INFINITE] = [0x77, 22, 0xffffffff];
const ROUTINE = 0x40;

/** @param {number} value */
const u32 = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];

/**
 * lib.dll: `routine` waits for the event it is given and answers ANSWER, stdcall.
 *
 * @param {32 | 64} bits
 */
const library = bits=>buildExe({ bits, dll: true, imageBase: 0x15000000,
    imports: { 'KERNEL32.dll': ['WaitForSingleObject'] }, codeSize: 0x80,
    exports: [{ name: 'routine', offset: ROUTINE }],
    code: ({ iat, code })=>{
        const main = [0xb8, ...u32(1), ...bits === 32 ? [0xc2, 0x0c, 0] : [0xc3]];
        const padded = [...main, ...new Array(ROUTINE - main.length).fill(0xcc)];
        const wait = iat('WaitForSingleObject');
        return [...padded, ...bits === 32
            // push INFINITE; push [esp+8]; call Wait; mov eax, ANSWER; ret 4
            ? [0x6a, 0xff, 0xff, 0x74, 0x24, 0x08, 0xff, 0x15, ...u32(wait),
                0xb8, ...u32(ANSWER), 0xc2, 0x04, 0x00]
            // sub rsp, 40; mov edx, INFINITE; call Wait; mov eax, ANSWER; add rsp, 40; ret
            : [0x48, 0x83, 0xec, 0x28, 0xba, ...u32(INFINITE), 0xff, 0x15,
                ...u32(wait - (code(ROUTINE + 15))), 0xb8, ...u32(ANSWER),
                0x48, 0x83, 0xc4, 0x28, 0xc3]];
    } });

/** @param {any} t @param {32 | 64} bits @param {(w: any) => void} body */
async function runs(t, bits, body){
    const app = await createApp({ imagePath: 'C:\\App\\program.exe', windows: 'win10',
        executable: widthProgram(bits, { imports: { 'KERNEL32.dll': ['LoadLibraryA', 'FreeLibrary',
            'GetProcAddress', 'GetModuleHandleA', 'CreateEventA', 'SetEvent', 'Sleep',
            'WaitForSingleObject', 'GetExitCodeThread', 'ExitProcess'],
        'ucrtbase.dll': ['_beginthreadex', '_beginthread', '_errno',
            '_set_invalid_parameter_handler'] },
        data: { library: 8, routine: 8, event: 8, thread: 8, code: 4, error: 8 },
        text: { file: 'lib.dll', name: 'routine' },
        routines: { told: { args: 0, body: ()=>{} } } }, w=>{
            body(w);
            w.exit();
        }),
        files: [{ path: 'C:\\App\\lib.dll', bytes: library(bits) }] });
    t.after(()=>app.dispose());
    return (await app.run({ timeoutMs: 50_000 })) >>> 0;
}

/** What `fold` makes of answers in their order. @param {number[]} values */
const folded = values=>values.reduce((sum, value)=>(Math.imul(sum, 31) + value) >>> 0, 0);
/** Whether EAX is zero, folded. @param {any} w */
const foldAbsent = w=>{
    w.put(0x85, 0xc0, 0x0f, 0x94, 0xc0, 0x0f, 0xb6, 0xc0); // test eax, eax; sete al; movzx eax, al
    w.fold();
};

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const name of ['_beginthreadex', '_beginthread'])
    {
        test(`a library let go of stays until its thread ends, ${name}, ${bits}-bit`,
            { timeout: 60_000 }, async t=>{
                const ex = name === '_beginthreadex';
                const code = await runs(t, bits, w=>{
                    w.call('LoadLibraryA', [at('file')]);
                    w.keep('library');
                    w.call('GetProcAddress', [held('library'), at('name')]);
                    w.keep('routine');
                    w.call('CreateEventA', [0, 1, 0, 0]);
                    w.keep('event');
                    w.call(name, ex ? [0, 0, held('routine'), held('event'), 0, 0]
                        : [held('routine'), 0, held('event')]);
                    w.keep('thread');
                    w.call('FreeLibrary', [held('library')]);
                    w.call('Sleep', [20]);
                    w.call('GetModuleHandleA', [at('file')]);
                    foldAbsent(w);
                    w.call('SetEvent', [held('event')]);
                    if (ex)
                    {
                        w.call('WaitForSingleObject', [held('thread'), 10_000]);
                        w.call('GetExitCodeThread', [held('thread'), at('code')]);
                        w.foldWord('code');
                    }
                    else
                    {
                        w.call('Sleep', [200]);
                    }
                    w.call('GetModuleHandleA', [at('file')]);
                    foldAbsent(w);
                });
                assert.equal(code, folded(ex ? [0, ANSWER, 1] : [0, 1]));
            });
    }

    test(`no routine to start in is refused, ${bits}-bit`, { timeout: 60_000 }, async t=>{
        const code = await runs(t, bits, w=>{
            w.call('_set_invalid_parameter_handler', [at('told')]);
            for (const [name, args] of /** @type {const} */ ([
                ['_beginthreadex', [0, 0, 0, 0, 0, 0]], ['_beginthread', [0, 0, 0]]]))
            {
                w.call(name, [...args]);
                w.fold();
                w.call('_errno');
                w.put(0x8b, 0x00); // mov eax, [eax]
                w.fold();
            }
        });
        assert.equal(code, folded([0, EINVAL, 0xffffffff, EINVAL]));
    });
}
