/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a call into the host costs the program that makes it, and a structure read or written in
 * it: a program of its own calls one user32 function in a loop, its structures on the stack or
 * in the image's data, in a process of each width. Two lengths of the loop are timed, and a call
 * is their difference, so neither the start nor the translation is in it.
 *
 *     node tools/bench/call-cost.mjs [--calls 400000] [--runs 5] [--bits 32,64] [--dist DIR]
 *
 * It runs the built package (`npm run build`); `--dist` names another build of it to compare.
 */

import { cpus } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildExe } from '../fixtures/make-pe.mjs';
import { commitHere } from '../lib/commit.mjs';
import { REPO_ROOT, isMain, number, option } from '../lib/common.mjs';

/** A structure of the call's: on the stack, or in the image's data. */
const STACK = 'stack';
const DATA = 'data';
/** What is called: the host's answer alone, then dwords of structures it reads and writes. */
export const CALLS = /** @type {const} */ ([
    { name: 'IsWindow', args: [0], does: 'nothing' },
    { name: 'IsRectEmpty', args: [STACK], does: 'reads 4' },
    { name: 'SetRectEmpty', args: [STACK], does: 'writes 4' },
    { name: 'SetRectEmpty', args: [DATA], does: 'writes 4' },
    { name: 'OffsetRect', args: [STACK, 1, 1], does: 'reads 4, writes 4' },
    { name: 'IntersectRect', args: [STACK, DATA, DATA], does: 'reads 8, writes 4' },
]);

/** @param {number} value */
const u32 = value=>[0, 8, 16, 24].map(shift=>value >>> shift & 255);

/**
 * A program that calls `name` of user32 `times` times, and ends.
 *
 * @param {32 | 64} bits @param {string} name @param {readonly (number | string)[]} args
 * @param {number} times
 */
export function callingProgram(bits, name, args, times){
    const long = bits === 64;
    return buildExe({ bits, codeSize: 0x200, imports: { 'USER32.dll': [name],
        'KERNEL32.dll': ['ExitProcess'] }, data: { structures: new Array(0x2000).fill(0) },
    code: ({ iat, at, code })=>{
        // A page the program's code is not on, as a linker lays data.
        const data = at('structures') + 0xfff & ~0xfff;
        // sub rsp, 0x88; or sub esp, 0x40 and mov ebp, esp: a structure lies past the arguments.
        const bytes = long ? [0x48, 0x81, 0xec, ...u32(0x88)] : [0x83, 0xec, 0x40, 0x89, 0xe5];
        /** @param {string} called  call [its import] */
        const call = called=>{
            bytes.push(0xff, 0x15, ...u32(long ? iat(called) - (code(bytes.length) + 6)
                : iat(called)));
        };
        bytes.push(0xbf, ...u32(times)); // mov edi, times
        const again = bytes.length;
        // mov ecx, n; mov edx, n; mov r8d, n - and lea rcx, [rsp+0x50], and so on
        const inRegister = [[0xb9], [0xba], [0x41, 0xb8]];
        const ofStack = [[0x48, 0x8d, 0x4c], [0x48, 0x8d, 0x54], [0x4c, 0x8d, 0x44]];
        (long ? args : args.slice().reverse()).forEach((arg, index)=>{
            const value = arg === DATA ? data : Number(arg);
            bytes.push(...arg === STACK ? long ? [...ofStack[index], 0x24, 0x50] : [0x55]
                : long ? [...inRegister[index], ...u32(value)] : [0x68, ...u32(value)]);
        });
        call(name);
        bytes.push(0xff, 0xcf, 0x0f, 0x85); // dec edi; jnz again
        bytes.push(...u32(again - (bytes.length + 4)));
        bytes.push(...long ? [0x31, 0xc9] : [0x6a, 0]); // ExitProcess(0)
        call('ExitProcess');
        return bytes;
    } });
}

/** A short loop, which has all but the calls in it. */
const SHORT = 1000;

/**
 * Nanoseconds a call, sorted, of `runs` runs.
 *
 * @param {(options: any) => Promise<any>} createApp @param {32 | 64} bits
 * @param {typeof CALLS[number]} call @param {{ calls: number, runs: number }} options
 */
export async function costOf(createApp, bits, { name, args }, { calls, runs }){
    /** @param {number} times */
    const timed = async times=>{
        const app = await createApp({ executable: callingProgram(bits, name, args, times),
            windows: 'win7' });
        const from = performance.now();
        const exitCode = await app.run({ timeoutMs: 120_000 });
        const ms = performance.now() - from;
        await app.dispose();
        if (exitCode !== 0)
        {
            throw new Error(`call-cost: ${name} ended the program with ${exitCode}: not measured`);
        }
        return ms;
    };
    await timed(calls / 10);
    const each = [];
    for (let run = 0; run < runs; run++)
    {
        const short = await timed(SHORT);
        each.push((await timed(calls + SHORT) - short) / calls * 1e6);
    }
    return each.sort((a, b)=>a - b);
}

if (isMain(import.meta.url))
{
    const options = { calls: number(process.argv, '--calls', 400_000),
        runs: number(process.argv, '--runs', 5) };
    const widths = (option(process.argv, '--bits') ?? '32,64').split(',').map(Number);
    const dist = resolve(option(process.argv, '--dist') ?? join(REPO_ROOT, 'modules/core/dist'));
    const { createApp } = await import(pathToFileURL(join(dist, 'core.js')).href);
    console.log(`${commitHere()}, ${dist}, node ${process.version}, ${cpus()[0].model},`
        + ` ${options.runs} runs of ${options.calls} calls; ns a call`);
    for (const call of CALLS)
    {
        const said = [];
        for (const bits of widths)
        {
            const each = await costOf(createApp, /** @type {32 | 64} */ (bits), call, options);
            said.push(`${bits}-bit ${each[each.length >> 1].toFixed(0).padStart(5)}`
                + ` (${each[0].toFixed(0)}-${/** @type {number} */ (each.at(-1)).toFixed(0)})`);
        }
        console.log(`${call.name.padEnd(14)}${call.args.filter(arg=>typeof arg === 'string')
            .join(', ').padEnd(18)}${call.does.padEnd(20)}${said.join('  ')}`);
    }
    process.exit(0);
}
