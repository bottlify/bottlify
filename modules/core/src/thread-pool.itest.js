/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The thread pool in a program of each width, on one executor and on two: a work item that
 * queues another, a timer queue's timer, a registered wait, a CreateThreadpoolWork and a file's
 * completion, whose routine takes the most arguments. Each routine leaves what it was handed,
 * whole, and the program ends with their sum.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

const INFINITE = 0xffffffff;
const WT_EXECUTEONLYONCE = 8;
const GENERIC_WRITE = 0x40000000;
const CREATE_ALWAYS = 2;
const FILE_FLAG_OVERLAPPED = 0x40000000;
/** Every parameter's high half in a 64-bit program, counted apart in the exit code. */
const HIGH = 2 ** 32;

/** @param {number} value @param {number} bytes */
const le = (value, bytes)=>Array.from({ length: bytes },
    (_, i)=>Math.floor(value / 256 ** i) % 256);

/**
 * The program: what it calls written as `call(name, ...args)`, an argument a number or the
 * place of a variable whose value it is.
 * @param {32 | 64} bits
 */
function poolProgram(bits){
    const long = bits === 64;
    const width = bits / 8;
    const zeros = new Array(width).fill(0);
    /** @type {string[]} */
    const cells = ['item', 'nested', 'timed', 'waited', 'worked', 'moved', 'object'];
    const ROUTINES = { item: 0x600, nested: 0x680, timed: 0x6c0, waited: 0x700, worked: 0x740,
        moved: 0x780 };
    return buildExe({
        bits,
        imports: { 'KERNEL32.dll': ['CreateEventA', 'SetEvent', 'QueueUserWorkItem', 'Sleep',
            'CreateTimerQueueTimer', 'RegisterWaitForSingleObject', 'CreateThreadpoolWork',
            'SubmitThreadpoolWork', 'WaitForThreadpoolWorkCallbacks', 'CreateFileA',
            'CreateThreadpoolIo', 'StartThreadpoolIo', 'WriteFile', 'ExitProcess'] },
        codeSize: 0x800,
        data: { ...Object.fromEntries([...cells, 'event', 'timer', 'wait', 'work', 'file', 'io']
            .map(name=>[name, zeros])), overlapped: new Array(40).fill(0),
        path: [...'C:\\pool.bin\0'].map(c=>c.charCodeAt(0)) },
        code: ({ iat, at, code })=>{
            /** @type {number[]} */
            const bytes = [];
            /** @typedef {number | { of: string }} Arg */
            /** `value` into a register by its number. @param {number} reg @param {Arg} value */
            const load = (reg, value)=>{
                const rex = long ? [0x48 | reg >> 3] : [];
                const constant = typeof value === 'number' ? value : at(value.of);
                bytes.push(...rex, 0xb8 | reg & 7, ...le(constant, width));
                if (typeof value !== 'number')
                {
                    // mov reg, [reg]
                    bytes.push(...long ? [0x48 | (reg >> 3) * 5] : [], 0x8b, (reg & 7) * 9);
                }
            };
            /** @param {string} name @param {Arg[]} args */
            const call = (name, ...args)=>{
                [...args.entries()].reverse().forEach(([i, value])=>{
                    if (long && i < 4)
                    {
                        load([1, 2, 8, 9][i], value);
                        return;
                    }
                    load(0, value);
                    bytes.push(...long ? [0x48, 0x89, 0x44, 0x24, 8 * i] : [0x50]);
                });
                load(0, iat(name));
                bytes.push(0xff, 0x10); // call [eax]
            };
            /** eax to a variable. @param {string} name */
            const keep = name=>{
                const rex = long ? [0x48] : [];
                bytes.push(...rex, 0x89, 0xc1); // mov ecx, eax
                load(0, at(name));
                bytes.push(...rex, 0x89, 0x08); // mov [eax], ecx
            };
            /** @param {string} name */
            const routine = name=>code(ROUTINES[/** @type {'item'} */ (name)]);
            /** @param {number} low @param {number} place */
            const parameter = (low, place)=>low * 16 ** place + (long ? HIGH : 0);
            if (long)
            {
                bytes.push(0x48, 0x83, 0xec, 0x48); // sub rsp, 48h
            }
            call('CreateEventA', 0, 0, 0, 0);
            keep('event');
            call('QueueUserWorkItem', routine('item'), parameter(1, 0), 0);
            call('CreateTimerQueueTimer', at('timer'), 0, routine('timed'), parameter(3, 2), 10,
                0, 0);
            call('RegisterWaitForSingleObject', at('wait'), { of: 'event' }, routine('waited'),
                parameter(4, 3), INFINITE, WT_EXECUTEONLYONCE);
            call('SetEvent', { of: 'event' });
            call('CreateThreadpoolWork', routine('worked'), parameter(5, 4), 0);
            keep('work');
            call('SubmitThreadpoolWork', { of: 'work' });
            call('WaitForThreadpoolWorkCallbacks', { of: 'work' }, 0);
            call('CreateFileA', at('path'), GENERIC_WRITE, 0, 0, CREATE_ALWAYS,
                FILE_FLAG_OVERLAPPED, 0);
            keep('file');
            call('CreateThreadpoolIo', { of: 'file' }, routine('moved'), 0, 0);
            keep('io');
            call('StartThreadpoolIo', { of: 'io' });
            call('WriteFile', { of: 'file' }, at('path'), 6, 0, at('overlapped'));
            call('Sleep', 300);
            // The sum: its low half, and the count of high halves above it.
            const rex = long ? [0x48] : [];
            bytes.push(...rex, 0x31, 0xdb); // xor ebx, ebx
            for (const name of cells)
            {
                load(0, { of: name });
                bytes.push(...rex, 0x01, 0xc3); // add ebx, eax
            }
            // The object its last argument was, less the object it is.
            load(0, { of: 'io' });
            bytes.push(...rex, 0x29, 0xc3); // sub ebx, eax
            if (long)
            {
                bytes.push(0x48, 0x89, 0xd9, 0x48, 0xc1, 0xe9, 0x20, // mov rcx, rbx; shr rcx, 32
                    0xc1, 0xe1, 0x18, 0x01, 0xd9); // shl ecx, 24; add ecx, ebx
                load(0, iat('ExitProcess'));
                bytes.push(0xff, 0x10);
            }
            else
            {
                bytes.push(0x53); // push ebx
                load(0, iat('ExitProcess'));
                bytes.push(0xff, 0x10);
            }
            /** A routine's nth argument into eax, as it was entered. @param {number} nth */
            const argument = nth=>bytes.push(...long
                ? [[0x48, 0x89, 0xc8], [0x48, 0x89, 0xd0]][nth] // mov rax, rcx; rdx
                    ?? [0x48, 0x8b, 0x44, 0x24, 8 + 8 * nth] // mov rax, [rsp+n]
                : [0x8b, 0x44, 0x24, 4 + 4 * nth]); // mov eax, [esp+n]
            /** Its nth of `count` arguments kept in its variable, then the rest, and the return.
             * @param {string} name @param {number} count @param {number} nth
             * @param {() => void} [rest] */
            const keeps = (name, count, nth, rest = ()=>{})=>{
                const start = ROUTINES[/** @type {'item'} */ (name)];
                assert.ok(bytes.length <= start, `${name} at ${start}, ${bytes.length} taken`);
                bytes.push(...new Array(start - bytes.length).fill(0xcc));
                argument(nth);
                keep(name);
                if (count === 6)
                {
                    argument(5);
                    keep('object');
                }
                if (long)
                {
                    bytes.push(0x48, 0x83, 0xec, 0x28);
                }
                rest();
                bytes.push(...long ? [0x48, 0x83, 0xc4, 0x28, 0xc3] : [0xc2, 4 * count, 0]);
            };
            keeps('item', 1, 0, ()=>call('QueueUserWorkItem', routine('nested'),
                parameter(2, 1), 0));
            // Taking none of its arguments off: a routine declared cdecl, which the loop bears.
            keeps('nested', 0, 0);
            keeps('timed', 2, 0);
            keeps('waited', 2, 0);
            keeps('worked', 3, 1);
            // The fifth, the bytes moved; the sixth, the object.
            keeps('moved', 6, 4);
            return bytes;
        },
    });
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const cores of [1, 2])
    {
        test(`work items, a timer, a wait and a work run on the pool's threads, ${bits}-bit, ${
            cores} executor${cores > 1 ? 's' : ''}`, { timeout: 120_000 }, async()=>{
            const app = await createApp({ executable: poolProgram(bits), cpu: { cores } });
            try
            {
                const code = await app.run({ timeoutMs: 60_000 });
                assert.equal((code >>> 0).toString(16), bits === 64 ? '5054327' : '54327');
            }
            finally
            {
                await app.dispose();
            }
        });
    }
}
