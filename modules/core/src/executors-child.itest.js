/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program a launcher starts has its executors as one started alone: opened by need, whoever
 * started it. Many games are run by a launcher that waits for them.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';
import { threadsProgram } from '../../../tools/fixtures/threads-program.mjs';

/** @param {number} value */
const u32 = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];

/** CreateProcess(child), WaitForSingleObject(INFINITE), ExitProcess(9). */
const launcher = ()=>buildExe({
    imports: { 'KERNEL32.dll': ['CreateProcessA', 'WaitForSingleObject', 'ExitProcess'] },
    data: {
        command: [...'C:\\App\\child.exe\0'].map(one=>one.charCodeAt(0)),
        startup: [...u32(68), ...new Array(64).fill(0)],
        info: new Array(16).fill(0),
    },
    codeSize: 0x80,
    code: ({ iat, at })=>[
        0x68, ...u32(at('info')), 0x68, ...u32(at('startup')),
        0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0,
        0x68, ...u32(at('command')), 0x6a, 0,
        0xff, 0x15, ...u32(iat('CreateProcessA')),
        0x6a, 0xff, 0xff, 0x35, ...u32(at('info')),
        0xff, 0x15, ...u32(iat('WaitForSingleObject')),
        0x6a, 9, 0xff, 0x15, ...u32(iat('ExitProcess')),
    ],
});

/** Two threads that compute, their main one waiting. */
const child = threadsProgram({ threads: 2, rounds: 60, turns: 4_000_000 });

for (const launched of [false, true])
{
    test(`two threads that compute have an executor each, ${launched ? 'started by a launcher'
        : 'started alone'}`, { timeout: 120_000 }, async t=>{
        const app = await createApp({ executable: launched ? launcher() : child,
            imagePath: launched ? 'C:\\App\\launcher.exe' : 'C:\\App\\child.exe',
            cpu: { cores: 2, eager: false, executorNeed: { windowMs: 50, opening: 200 } },
            storage: { load: async()=>({
                files: [{ path: 'C:\\App\\child.exe', bytes: child }] }) } });
        t.after(()=>app.dispose());
        /** @type {Promise<number>} */
        const ending = app.run({ timeoutMs: 100_000 });
        let most = 0;
        let elsewhere = 0;
        let over = false;
        ending.then(()=>{
            over = true;
        }, ()=>{
            over = true;
        });
        const goesOn = ()=>!over && elsewhere === 0;
        while (goesOn())
        {
            await new Promise(resolve=>setTimeout(resolve, 50));
            const { processes } = await app.debug.figures('executorsOpened,elsewhereRetired');
            most = Math.max(most, processes.length);
            for (const { figures } of processes)
            {
                for (const [name, value] of Object.entries(figures))
                {
                    elsewhere = Math.max(elsewhere, name.endsWith('executorsOpened')
                        ? Array.isArray(value) ? value.length : Number(value) : 0);
                }
            }
        }
        t.diagnostic(`processes ${most}, opened ${elsewhere}`);
        assert.equal(most, launched ? 2 : 1);
        assert.ok(elsewhere > 0, 'a second executor opened');
        assert.equal((await ending) >>> 0, launched ? 9 : 0);
    });
}
