/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a wait on the message queue costs and gives: the engine sleeps once for each, not again
 * with the answer made; and messages posted as such waits time out are all taken, in their order.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp, pagePacing } from './app.js';
import { at, held, u32, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const QS_ALLINPUT = 0x4ff;
const PM_REMOVE = 1;
const WM_USER = 0x400;

/** The engine's sleeps in a program of so many waits of a millisecond, one after another.
 * @param {32 | 64} bits @param {number} waits */
async function sleepsOf(bits, waits){
    let sleeps = 0;
    // Slept to a deadline, as the product does: without `nap` it goes round the event loop.
    const pacing = pagePacing({ hidden: ()=>false,
        nap: ms=>new Promise(resolve=>void setTimeout(resolve, ms)),
        macrotask: ()=>new Promise(resolve=>setImmediate(resolve)) });
    const app = await createApp({ exitNotice: false, cpu: { cores: 1 },
        pacing: { ...pacing, wait: (/** @type {any} */ until)=>{
            sleeps++;
            return pacing.wait(until);
        } },
        executable: widthProgram(bits, {
            imports: { 'KERNEL32.dll': ['Sleep', 'ExitProcess'],
                'USER32.dll': ['MsgWaitForMultipleObjects'] },
            data: { left: u32(waits) },
        }, w=>{
            // The clock, behind since the program was loaded, catches up here.
            w.call('Sleep', [1000]);
            w.label('again');
            w.call('MsgWaitForMultipleObjects', [0, 0, 0, 1, QS_ALLINPUT]);
            w.add('left', -1);
            w.compare('left', 0, 0);
            w.jump('jnz', 'again');
            w.exit();
        }) });
    try
    {
        await app.run({ timeoutMs: 40_000 });
        return sleeps;
    }
    finally
    {
        await app.dispose();
    }
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`a wait on the queue that times out is one sleep: ${bits} bits`,
        { timeout: 60_000 }, async()=>{
            // Of two runs, one longer: what a run sleeps beside its waits falls away.
            const MORE = 800;
            const a = (await sleepsOf(bits, 100 + MORE) - await sleepsOf(bits, 100)) / MORE;
            assert.ok(a > 0.5 && a < 1.3, `${a.toFixed(2)} sleeps a wait`);
        });

    for (const cores of [1, 2])
    {
        test(`messages posted as waits time out are taken once each, in order: ${bits} bits,`
            + ` executors: ${cores}`, { timeout: 60_000 }, async t=>{
            const POSTS = 150;
            const app = await createApp({ exitNotice: false, cpu: { cores, eager: cores > 1 },
                executable: widthProgram(bits, {
                    imports: { 'KERNEL32.dll': ['CreateThread', 'GetCurrentThreadId', 'Sleep',
                        'ExitProcess'], 'USER32.dll': ['MsgWaitForMultipleObjects',
                        'PeekMessageA', 'PostThreadMessageA'] },
                    data: { main: 8, message: 64, count: 4, left: u32(POSTS), taken: 4 },
                    // One each millisecond, as the main thread's waits of one end.
                    routines: { poster: { args: 1, body: w=>{
                        w.label('post');
                        w.call('PostThreadMessageA', [held('main'), WM_USER, held('count'), 0]);
                        w.add('count', 1);
                        w.call('Sleep', [1]);
                        w.add('left', -1);
                        w.compare('left', 0, 0);
                        w.jump('jnz', 'post');
                    } } },
                }, w=>{
                    w.call('GetCurrentThreadId');
                    w.keep('main');
                    w.call('PeekMessageA', [at('message'), 0, 0, 0, 0]);
                    w.call('CreateThread', [0, 0, at('poster'), 0, 0, 0]);
                    w.label('wait');
                    w.call('MsgWaitForMultipleObjects', [0, 0, 0, 1, QS_ALLINPUT]);
                    w.label('peek');
                    w.call('PeekMessageA', [at('message'), 0, 0, 0, PM_REMOVE]);
                    w.test();
                    w.jump('jz', 'wait');
                    // Its number is wParam.
                    w.foldWord('message', bits === 64 ? 16 : 8);
                    w.add('taken', 1);
                    w.compare('taken', 0, POSTS);
                    w.jump('jnz', 'peek');
                    w.exit();
                }) });
            t.after(()=>app.dispose());
            let expected = 0;
            for (let one = 0; one < POSTS; one++)
            {
                expected = Math.imul(expected, 31) + one >>> 0;
            }
            assert.equal(await app.run({ timeoutMs: 40_000 }) >>> 0, expected);
        });
    }
}
