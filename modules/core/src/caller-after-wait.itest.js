/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A call that waits answers its caller wherever that one runs: a program of calls that go on after
 * a wait, with the last error read behind each, says the same on the second executor
 * (`cpu.placement` `beside`), where nobody stands on the process's own, as it does on the first.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { at, held, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const [STGM_READ, DPA_APPEND] = [0, 0x7fffffff];

/** @typedef {import('../../../tools/fixtures/width-program.mjs').Writer} Writer */
/** What each library does after it has waited, and what the program folds of it.
 * @type {Record<string, { imports: Record<string, string[]>, run: (w: Writer) => void }>} */
const CASES = {
    'a stream on a file that is not there': {
        imports: { 'SHLWAPI.dll': ['SHCreateStreamOnFileA'] }, run: w=>{
            w.call('SHCreateStreamOnFileA', [at('absent'), STGM_READ, at('out')]);
        } },
    'a stream on a file, its size and its end': {
        imports: { 'SHLWAPI.dll': ['SHCreateStreamOnFileA'] }, run: w=>{
            w.call('SHCreateStreamOnFileA', [at('present'), STGM_READ, at('out')]);
            w.fold();
            w.method('out', 5, w.long ? [0, 2, at('at')] : [0, 0, 2, at('at')]); // Seek to the end
            w.fold();
            w.foldWord('at');
            w.method('out', 2);
        } },
    'a program\'s own function called for each pointer': {
        imports: { 'COMCTL32.dll': ['DPA_Create', 'DPA_InsertPtr', 'DPA_Sort'] }, run: w=>{
            w.call('DPA_Create', [4]);
            w.keep('out');
            for (const value of [30, 10, 20])
            {
                w.call('DPA_InsertPtr', [held('out'), DPA_APPEND, value]);
            }
            w.call('DPA_Sort', [held('out'), at('order'), 0]);
        } },
    'an activation context that is not there': {
        imports: { 'KERNEL32.dll': ['CreateActCtxA'] }, run: w=>{
            w.store('context', 0, w.long ? 56 : 32);
            w.address('absent');
            w.keep('context', 8);
            w.call('CreateActCtxA', [at('context')]);
        } },
};

/** @param {Uint8Array} executable @param {'beside' | undefined} placement */
const codeOf = async(executable, placement)=>{
    const app = await createApp({ executable, exitNotice: false,
        files: [{ path: 'C:\\here.txt', bytes: new Uint8Array(321) }],
        cpu: { cores: 2, eager: true, ...placement ? { placement } : {} } });
    try
    {
        return (await app.run({ timeoutMs: 40_000 })) >>> 0;
    }
    finally
    {
        await app.dispose();
    }
};

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const [what, { imports, run }] of Object.entries(CASES))
    {
        const executable = widthProgram(bits, {
            imports: { ...imports, 'KERNEL32.dll': [...new Set(['ExitProcess', 'GetLastError',
                'SetLastError', ...imports['KERNEL32.dll'] ?? []])] },
            data: { out: 8, at: 8, context: 64 },
            text: { absent: 'C:\\absent.txt', present: 'C:\\here.txt' },
            routines: { order: { args: 3, answers: 0, body: w=>w.call('GetLastError') } },
        }, w=>{
            w.call('SetLastError', [0x1234]);
            run(w);
            w.fold();
            w.call('GetLastError');
            w.fold();
            w.exit();
        });
        test(`${what}: the same on either executor, ${bits} bits`, { timeout: 90_000 }, async()=>{
            assert.equal(await codeOf(executable, 'beside'), await codeOf(executable, undefined));
        });
    }
}
