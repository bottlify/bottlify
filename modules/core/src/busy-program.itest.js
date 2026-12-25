/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program that never rests, asking for messages or the time round and round, still leaves the
 * host its look: what the page sends, a file's bytes and the browser's own timers wait for the
 * turn's end. A turn was counted in instructions alone where no other thread waited, and one of
 * cheap calls into the host lasted 180 ms and more: a key was heard that much later.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { at, widthProgram } from '../../../tools/fixtures/width-program.mjs';
import { createApp, pagePacing } from './app.js';

/** The look a person does not feel; the loop means to make one each 4 ms. */
const HEARD_MS = 10;
const RUNS_MS = 1500;

/** What a program does round and round. @type {Record<string, (w: any) => void>} */
const ROUNDS = {
    'PeekMessage': w=>w.call('PeekMessageA', [at('msg'), 0, 0, 0, 1]),
    'GetTickCount': w=>w.call('GetTickCount', []),
    'GetMessage of a window it never paints': w=>w.call('GetMessageA', [at('msg'), 0, 0, 0]),
};

for (const [name, round] of Object.entries(ROUNDS))
{
    for (const bits of /** @type {const} */ ([32, 64]))
    {
        test(`the host has its look while a program goes round ${name}, ${bits} bits`,
            { timeout: 60_000 }, async t=>{
                const macrotask = ()=>new Promise(resolve=>void setImmediate(resolve));
                const paced = pagePacing({ hidden: ()=>false, macrotask });
                /** How long each turn kept the thread, ms. @type {number[]} */
                const turns = [];
                let from = performance.now();
                const pacing = { ...paced, yield: (/** @type {any} */ pending)=>{
                    turns.push(performance.now() - from);
                    const trip = paced.yield(pending);
                    const back = ()=>{
                        from = performance.now();
                    };
                    return trip === null ? back() ?? null : trip.then(back);
                } };
                const app = await createApp({ pacing, cpu: { cores: 1 }, exitNotice: false,
                    executable: widthProgram(bits, {
                        imports: { 'KERNEL32.dll': ['GetTickCount', 'ExitProcess'],
                            'USER32.dll': ['PeekMessageA', 'GetMessageA', 'CreateWindowExA'] },
                        data: { msg: 64 }, text: { name: 'STATIC' },
                    }, w=>{
                        w.call('CreateWindowExA', [0, at('name'), at('name'), 0x90000000, 0, 0,
                            64, 64, 0, 0, 0, 0]);
                        w.label('again');
                        round(w);
                        w.jump('jmp', 'again');
                    }) });
                t.after(()=>app.dispose());
                await assert.rejects(app.run({ timeoutMs: RUNS_MS }), /did not finish/);
                // Past the start; the median, as another process may have the processor.
                const of = turns.slice(turns.length >> 1).sort((a, b)=>a - b);
                assert.ok(of.length > 0 && of[of.length >> 1] <= HEARD_MS,
                    `${of.length} turns, the middle one ${of[of.length >> 1]?.toFixed(1)} ms`);
            });
    }
}
