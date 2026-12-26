/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How many waits of so many milliseconds a program that makes one after another has in a second,
 * as a game that limits its frames so counts on: on the clock its own instructions move, so that
 * nothing but the waits' own ends is in the figure. MsgWaitForMultipleObjects is not among them:
 * the run loop does not know its deadline and looks every 4 ms, so that 1 ms lasts 5.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { held, u32, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const WAITS = 60;

/** Each way to wait, by its call.
 * @type {Record<string, (ms: number) => { name: string, args: any[] }>} */
const WAYS = Object.fromEntries(/** @type {[string, (ms: number) => any[]][]} */ ([
    ['Sleep', ms=>[ms]],
    ['SleepEx', ms=>[ms, 1]],
    ['WaitForSingleObject', ms=>[held('never'), ms]],
]).map(([name, args])=>[name, ms=>({ name, args: args(ms) })]));

for (const [way, call] of Object.entries(WAYS))
{
    for (const ms of [1, 5, 16])
    {
        test(`${way}(${ms}) one after another lasts ${ms} ms each, no more`,
            { timeout: 60_000 }, async t=>{
                const executable = widthProgram(32, {
                    imports: { 'KERNEL32.dll': ['Sleep', 'SleepEx', 'WaitForSingleObject',
                        'CreateEventA', 'GetTickCount', 'ExitProcess'] },
                    data: { never: 4, left: u32(WAITS) },
                }, w=>{
                    w.call('CreateEventA', [0, 0, 0, 0]);
                    w.keep('never');
                    // From a wait's end: the first begins anywhere in a millisecond.
                    w.call('Sleep', [1]);
                    w.call('GetTickCount');
                    w.put(0x89, 0xc3); // mov ebx, eax
                    w.label('again');
                    const { name, args } = call(ms);
                    w.call(name, args);
                    w.add('left', -1);
                    w.compare('left', 0, 0);
                    w.jump('jnz', 'again');
                    w.call('GetTickCount');
                    w.put(0x29, 0xd8); // sub eax, ebx
                    w.fold();
                    w.exit();
                });
                const app = await createApp({ executable, exitNotice: false,
                    cork: { config: { clock: 'virtual' } }, cpu: { cores: 1 } });
                t.after(()=>app.dispose());
                assert.equal(await app.run({ timeoutMs: 40_000 }), WAITS * ms);
            });
    }
}

test('a program that works 4 ms and sleeps what is left of 16 has a frame each 16 ms',
    { timeout: 60_000 }, async t=>{
        const FRAME_MS = 16;
        const WORK_MS = 4;
        const executable = widthProgram(32, {
            imports: { 'KERNEL32.dll': ['Sleep', 'GetTickCount', 'ExitProcess'] },
            data: { left: u32(WAITS), rest: 4 },
        }, w=>{
            const sinceFrame = ()=>{
                w.call('GetTickCount');
                w.put(0x29, 0xf0); // sub eax, esi
            };
            w.call('Sleep', [1]);
            w.call('GetTickCount');
            w.put(0x89, 0xc3); // mov ebx, eax
            w.label('frame');
            w.call('GetTickCount');
            w.put(0x89, 0xc6); // mov esi, eax
            w.label('work');
            sinceFrame();
            w.put(0x83, 0xf8, WORK_MS, 0x19, 0xc0); // cmp eax, WORK_MS; sbb eax, eax
            w.test();
            w.jump('jnz', 'work');
            sinceFrame();
            w.put(0xf7, 0xd8, 0x83, 0xc0, FRAME_MS); // neg eax; add eax, FRAME_MS
            w.keep('rest');
            w.call('Sleep', [held('rest')]);
            w.add('left', -1);
            w.compare('left', 0, 0);
            w.jump('jnz', 'frame');
            w.call('GetTickCount');
            w.put(0x29, 0xd8); // sub eax, ebx
            w.fold();
            w.exit();
        });
        const app = await createApp({ executable, exitNotice: false,
            cork: { config: { clock: 'virtual' } }, cpu: { cores: 1 } });
        t.after(()=>app.dispose());
        assert.equal(await app.run({ timeoutMs: 40_000 }), WAITS * FRAME_MS);
    });
