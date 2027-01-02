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
    ...Object.fromEntries(/** @type {[string, any[]][]} */ ([['gethostbyname', [at('unknown')]],
        ['getaddrinfo', [at('unknown'), 0, 0, at('out')]]]).map(([name, args])=>[
        `a name nobody knows, asked by ${name}`, {
            imports: { 'WS2_32.dll': ['WSAStartup', 'WSAGetLastError', name] },
            run: (/** @type {Writer} */ w)=>{
                w.call('WSAStartup', [0x202, at('winsock')]);
                w.call(name, args);
                w.fold();
                w.call('WSAGetLastError');
            } }])),
};

/** A resolver that takes its time and knows no name. */
const network = { resolve: ()=>new Promise(resolve=>setTimeout(resolve, 20, [])) };

/** @param {Uint8Array} executable @param {'beside' | undefined} placement */
const codeOf = async(executable, placement)=>{
    const app = await createApp({ executable, exitNotice: false,
        files: [{ path: 'C:\\here.txt', bytes: new Uint8Array(321) }],
        win32: { network },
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
            data: { out: 8, at: 8, context: 64, winsock: 512 },
            text: { absent: 'C:\\absent.txt', present: 'C:\\here.txt',
                unknown: 'nobody.example' },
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

const [WSAHOST_NOT_FOUND, MINE] = [11001, 0x4321];

/**
 * One thread asks for a name nobody knows; the other sets a code of its own and goes round till
 * that is over. Each then finds its own code, in this order: the asker's in the low word.
 *
 * @param {32 | 64} bits
 */
const twoThreads = bits=>widthProgram(bits, {
    imports: { 'WS2_32.dll': ['WSAStartup', 'WSAGetLastError', 'gethostbyname'],
        'KERNEL32.dll': ['CreateThread', 'SetLastError', 'GetLastError', 'Sleep', 'ExitProcess'] },
    data: { winsock: 512, asked: 8, over: 8, mine: 8 },
    text: { unknown: 'nobody.example' },
    routines: { asks: { args: 1, body: w=>{
        w.store('asked', 0, 1);
        w.call('gethostbyname', [at('unknown')]);
        w.call('WSAGetLastError');
        w.keep('over');
    } } },
}, w=>{
    w.call('WSAStartup', [0x202, at('winsock')]);
    w.call('CreateThread', [0, 0, at('asks'), 0, 0, 0]);
    w.label('not asked');
    w.call('Sleep', [0]);
    w.compare('asked', 0, 0);
    w.jump('jz', 'not asked');
    w.call('SetLastError', [MINE]);
    w.label('goes on');
    w.compare('over', 0, 0);
    w.jump('jz', 'goes on');
    w.call('GetLastError');
    w.keep('mine');
    w.load('mine');
    w.put(0xc1, 0xe0, 16); //                            shl eax, 16
    w.keep('mine');
    w.load('over');
    w.keep('asked');
    w.load('mine');
    w.put(0x89, 0xc1); //                                mov ecx, eax
    w.load('asked');
    w.put(0x09, 0xc8, 0x89, 0xc7); //                    or eax, ecx; mov edi, eax
    w.exit();
});

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const placement of [undefined, /** @type {const} */ ('beside')])
    {
        test(`a name asked for by one thread fails for it, and leaves another its own code, ${bits
        } bits, ${placement ?? 'as they come'}`, { timeout: 90_000 }, async()=>{
            const said = await codeOf(twoThreads(bits), placement);
            assert.equal(said.toString(16), ((MINE << 16 | WSAHOST_NOT_FOUND) >>> 0).toString(16));
        });
    }
}
