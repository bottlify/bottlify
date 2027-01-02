/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * WinHTTP over the embedder's `http`, from a program: one that waits for its request, and one that
 * goes by what its callback is told, on a thread of the library's own, each next step from within
 * the callback, and sleeps until its handle has closed.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { at, held, widthProgram } from '../../../tools/fixtures/width-program.mjs';

/** @typedef {import('../../../tools/fixtures/width-program.mjs').Writer} Writer */

const WINHTTP_FLAG_ASYNC = 0x10000000;
const INFINITE = 0xffffffff;
const ANSWER = 7;
/** WINHTTP_CALLBACK_STATUS_*. */
const [SENT, ANSWERED, READ, CLOSING] = [0x400000, 0x20000, 0x80000, 0x800];

/** The callback's third argument, its status, kept: pushed past the return address and EBP, or in
 * r8. @param {Writer} w */
const keepStatus = w=>{
    w.put(...w.long ? [0x44, 0x89, 0xc0] : [0x8b, 0x45, 0x10]); // mov eax, r8d | [ebp+16]
    w.keep('status');
};

/** UTF-16 with its end. @param {string} text */
const wide = text=>[...text, '\0'].flatMap(unit=>[unit.charCodeAt(0), 0]);

/** @param {32 | 64} bits @param {boolean} isAsync */
const program = (bits, isAsync)=>widthProgram(bits, {
    imports: {
        'WINHTTP.dll': ['WinHttpOpen', 'WinHttpConnect', 'WinHttpOpenRequest', 'WinHttpSendRequest',
            'WinHttpReceiveResponse', 'WinHttpReadData', 'WinHttpCloseHandle',
            'WinHttpSetStatusCallback'],
        'KERNEL32.dll': ['CreateEventA', 'SetEvent', 'WaitForSingleObject', 'ExitProcess',
            'GetCurrentThreadId'],
    },
    data: { session: 8, connection: 8, request: 8, over: 8, status: 8, got: 16, read: 8, mine: 8,
        its: 8, server: wide('server.test'), object: wide('/in') },
    routines: { told: { args: 5, body: w=>{
        w.put(...w.long ? [] : [0x55, 0x89, 0xe5]); // push ebp; mov ebp, esp
        keepStatus(w);
        w.call('GetCurrentThreadId');
        w.keep('its');
        const steps = /** @type {[number, () => void][]} */ ([
            [SENT, ()=>w.call('WinHttpReceiveResponse', [held('request'), 0])],
            [ANSWERED, ()=>w.call('WinHttpReadData', [held('request'), at('got'), 4, 0])],
            [READ, ()=>w.call('WinHttpCloseHandle', [held('request')])],
            [CLOSING, ()=>w.call('SetEvent', [held('over')])]]);
        for (const [status, next] of steps)
        {
            w.compare('status', 0, status);
            w.jump('jnz', `not${status}`);
            next();
            w.label(`not${status}`);
        }
        w.put(...w.long ? [] : [0xc9]); // leave
    } } },
}, w=>{
    w.call('CreateEventA', [0, 0, 0, 0]);
    w.keep('over');
    w.call('GetCurrentThreadId');
    w.keep('mine');
    w.call('WinHttpOpen', [0, 1, 0, 0, isAsync ? WINHTTP_FLAG_ASYNC : 0]);
    w.keep('session');
    if (isAsync)
    {
        w.call('WinHttpSetStatusCallback', [held('session'), at('told'), SENT | ANSWERED | READ
            | CLOSING, 0]);
    }
    w.call('WinHttpConnect', [held('session'), at('server'), 0, 0]);
    w.keep('connection');
    w.call('WinHttpOpenRequest', [held('connection'), 0, at('object'), 0, 0, 0, 0]);
    w.keep('request');
    w.call('WinHttpSendRequest', [held('request'), 0, 0, 0, 0, 0, 0]);
    if (isAsync)
    {
        w.call('WaitForSingleObject', [held('over'), INFINITE]);
        // Told on a thread that is not this one.
        w.foldSame('mine', 'its');
    }
    else
    {
        w.call('WinHttpReceiveResponse', [held('request'), 0]);
        w.call('WinHttpReadData', [held('request'), at('got'), 4, at('read')]);
    }
    w.foldWord('got');
    w.exit();
});

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const isAsync of [false, true])
    {
        test(`a program gets what its server answers, ${isAsync ? 'called back' : 'waiting for it'
        }, at ${bits} bits`, { timeout: 60_000 }, async()=>{
            /** @type {string[]} */
            const asked = [];
            const app = await createApp({ executable: program(bits, isAsync), exitNotice: false,
                win32: { http: async(/** @type {any} */ { method, url })=>{
                    asked.push(`${method} ${url}`);
                    await new Promise(resolve=>setTimeout(resolve, 5));
                    return { status: 200, body: Uint8Array.of(ANSWER, 0, 0, 0) };
                } } });
            try
            {
                const code = await app.run({ timeoutMs: 30_000 });
                assert.deepEqual(asked, ['GET http://server.test/in']);
                assert.equal(code >>> 0, ANSWER);
            }
            finally
            {
                await app.dispose();
            }
        });
    }
}
