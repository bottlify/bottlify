/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A library found at a second place is still the caller's load: its DllMain runs on the thread
 * that asked, though the first place - a library whose own import is missing - was waited for,
 * and the thread on the processor by then is another, or none.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';
import { at, held, u32, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const WHO_AT = 0x100;
/** GetCurrentThread's answer. */
const THIS_THREAD = -2;
/** Long enough for the machine to go on with other threads. */
const WAIT_MS = 30;

/**
 * A library whose DLL_PROCESS_ATTACH waits a while and keeps the thread it runs on, which `who`
 * answers.
 *
 * @param {32 | 64} bits @param {number} imageBase
 */
const probe = (bits, imageBase)=>{
    const long = bits === 64;
    return buildExe({ bits, dll: true, imageBase, codeSize: 0x200,
        imports: { 'KERNEL32.dll': ['Sleep', 'GetCurrentThreadId'] },
        exports: [{ name: 'who', offset: WHO_AT }], data: { thread: u32(0) },
        code: ({ iat, at: placed, code })=>{
            /** @type {number[]} */
            const bytes = [];
            /** An instruction on memory; from where it stands at 64 bits, as the image may lie
             * elsewhere. @param {number[]} op @param {number} address */
            const on = (op, address)=>void bytes.push(...op, ...u32(long
                ? address - code(bytes.length + op.length + 4) : address));
            const thread = placed('thread');
            const reason = long ? [0x83, 0xfa, 0x01] : [0x83, 0x7c, 0x24, 0x08, 0x01];
            const wait = long ? [0x48, 0x83, 0xec, 0x28, 0xb9, ...u32(WAIT_MS)]
                : [0x6a, WAIT_MS];
            // jnz over it: both calls, the store and the stack given back.
            bytes.push(...reason, 0x75, wait.length + 18 + (long ? 4 : 0), ...wait);
            on([0xff, 0x15], iat('Sleep'));
            on([0xff, 0x15], iat('GetCurrentThreadId'));
            on([0x89, 0x05], thread); //                     mov [thread], eax
            bytes.push(...long ? [0x48, 0x83, 0xc4, 0x28] : [],
                0xb8, ...u32(1), ...long ? [0xc3] : [0xc2, 0x0c, 0x00]);
            bytes.push(...new Array(WHO_AT - bytes.length).fill(0xcc));
            on([0x8b, 0x05], thread); //                     mov eax, [thread]
            return [...bytes, 0xc3];
        } });
};
/**
 * One found first, and refused once the library it needs beside the absent one is in.
 *
 * @param {32 | 64} bits
 */
const broken = bits=>buildExe({ bits, dll: true, imageBase: 0x0b000000,
    imports: { 'slow.dll': ['who'], 'absent.dll': ['nothing'] },
    code: ()=>[0xb8, ...u32(1), ...bits === 64 ? [0xc3] : [0xc2, 0x0c, 0x00]] });

/** @typedef {import('../../../tools/fixtures/width-program.mjs').Writer} Writer */
/** @type {Record<string, (w: Writer) => void>} */
const ROADS = {
    'LoadLibrary, the folder SetDllDirectory named': w=>{
        w.call('SetDllDirectoryA', [at('good')]);
        w.call('LoadLibraryA', [at('name')]);
        w.keep('library');
    },
    'LdrLoadDll, the second folder of its path': w=>{
        w.call('RtlInitUnicodeString', [at('counted'), at('wideName')]);
        w.call('LdrLoadDll', [at('path'), 0, at('counted'), at('library')]);
    },
};
/** @param {string} text */
const wide = text=>[...Buffer.from(`${text}\0`, 'utf16le')];

for (const bits of /** @type {const} */ ([32, 64]))
{
    const files = [{ path: 'C:\\App\\probe.dll', bytes: broken(bits) },
        { path: 'C:\\first\\probe.dll', bytes: broken(bits) },
        { path: 'C:\\good\\probe.dll', bytes: probe(bits, 0x0a000000) },
        { path: 'C:\\App\\slow.dll', bytes: probe(bits, 0x0c000000) }];
    for (const [road, load] of Object.entries(ROADS))
    {
        const executable = widthProgram(bits, {
            imports: { 'KERNEL32.dll': ['CreateThread', 'ExitProcess', 'FreeLibrary',
                'GetCurrentThreadId', 'GetProcAddress', 'LoadLibraryA', 'SetDllDirectoryA',
                'SetThreadAffinityMask', 'Sleep'],
            'ntdll.dll': ['LdrLoadDll', 'RtlInitUnicodeString'] },
            data: { counted: 16, library: 8, thread: 8, asked: 8, who: 8,
                path: wide('C:\\first;C:\\good'), wideName: wide('probe.dll') },
            text: { good: 'C:\\good', name: 'probe.dll', whoName: 'who' },
            // Another thread to be on the processor meanwhile.
            routines: { other: { args: 1, body: w=>{
                w.label('again');
                w.call('Sleep', [0]);
                w.jump('jmp', 'again');
            } } },
        }, w=>{
            w.call('CreateThread', [0, 0, at('other'), 0, 0, at('thread')]);
            // On the second executor, where there is one, and through a turn of it.
            w.call('SetThreadAffinityMask', [THIS_THREAD, 2]);
            w.call('Sleep', [1]);
            load(w);
            w.call('GetProcAddress', [held('library'), at('whoName')]);
            w.test();
            w.jump('jz', 'none');
            w.put(0xff, 0xd0); // call eax
            w.keep('who');
            w.call('GetCurrentThreadId');
            w.keep('asked');
            w.foldSame('who', 'asked');
            w.call('FreeLibrary', [held('library')]);
            w.fold();
            w.label('none');
            w.exit();
        });
        for (const cores of [1, 2])
        {
            test(`DllMain runs on the thread that asked: ${road}, ${bits} bits, ${cores}`
                + ' executors', { timeout: 60_000 }, async t=>{
                const app = await createApp({ executable, files, cpu: { cores, eager: true },
                    imagePath: 'C:\\App\\app.exe', exitNotice: false });
                t.after(()=>app.dispose());
                assert.equal(await app.run({ timeoutMs: 40_000 }), 1 * 31 + 1);
            });
        }
    }
}
