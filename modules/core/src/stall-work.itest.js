/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a run of several processes did while its frames stood, asked as a page asks it: by the
 * watch for stops, over the page's link to the engine.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { createApp } from './index.js';
import { watchStalls } from './host/stall-watch.js';
import { placeSleeps } from './system/sleeps.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

const u32 = (/** @type {number} */ value)=>[0, 8, 16, 24].map(at=>(value >>> at) & 0xff);

/** Counts and sleeps by turns until it is stopped. */
const BUSY = [0xb9, ...u32(0x20000), 0x49, 0x75, 0xfd];

/** Starts C:\child.exe, then works and sleeps by turns, whatever becomes of the child. */
const parent = ()=>buildExe({
    imports: { 'KERNEL32.dll': ['CreateProcessA', 'Sleep'] },
    data: { command: [...Buffer.from('C:\\child.exe'), 0],
        startup: [...u32(68), ...new Array(64).fill(0)], info: new Array(16).fill(0) },
    codeSize: 0x80,
    code: ({ iat, at })=>[
        0x68, ...u32(at('info')), 0x68, ...u32(at('startup')),
        0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0,
        0x68, ...u32(at('command')), 0x6a, 0, 0xff, 0x15, ...u32(iat('CreateProcessA')),
        ...BUSY, 0x6a, 1, 0xff, 0x15, ...u32(iat('Sleep')), 0xeb, 0xee],
});

/** @typedef {'works on' | 'sleeps' | 'is over'} Does */

/** What a process ran by now: 0 while it only starts, null where there is none.
 * @param {any} app @param {string} name @returns {Promise<number | null>} */
const ranOf = async(app, name)=>{
    const { processes } = await app.debug.work();
    const found = processes.find((/** @type {any} */ one)=>one.image.endsWith(name));
    return found === undefined ? null : found.instructions ?? 0;
};
/** Till `come` answers so, however busy the machine is.
 * @param {() => Promise<boolean>} come @param {string} what */
const until = async(come, what)=>{
    for (const from = performance.now(); !await come();)
    {
        assert.ok(performance.now() - from < 40_000, what);
        await new Promise(done=>setTimeout(done, 50));
    }
};
/** More than the parent runs before its child is made. */
const PAST_MAKING = 1e6;

/** @param {Does} does */
const child = does=>buildExe({
    imports: { 'KERNEL32.dll': ['ExitProcess', 'Sleep'] },
    code: ({ iat })=>(does === 'is over' ? [0x6a, 0, 0xff, 0x15, ...u32(iat('ExitProcess'))]
        : does === 'sleeps' ? [0x6a, 0xff, 0xff, 0x15, ...u32(iat('Sleep'))]
            : [...BUSY, 0x6a, 1, 0xff, 0x15, ...u32(iat('Sleep')), 0xeb, 0xee]),
});

for (const concurrency of /** @type {const} */ ([1, 2]))
{
    for (const does of /** @type {const} */ (['works on', 'sleeps', 'is over']))
    {
        test(`a stop tells what the program did beside a child that ${does}, ${
            concurrency} at once`, { timeout: 120_000 }, async()=>{
            const app = await createApp({ host: 'thread', executable: parent(), concurrency,
                imagePath: 'C:\\parent.exe',
                files: [{ path: 'C:\\child.exe', bytes: child(does) }] });
            const page = await createMemory({ memory: { hot: 4 << 20 }, threads: 2 });
            /** @type {string[]} */
            const said = [];
            /** @type {() => void} */
            let look = ()=>{};
            let [clock, frames] = [0, 0];
            const pass = (/** @type {number} */ ms, shows = false)=>{
                for (const end = clock + ms; clock < end;)
                {
                    clock += 25;
                    frames += shows ? 1 : 0;
                    look();
                }
            };
            const real = (/** @type {number} */ ms)=>new Promise(done=>setTimeout(done, ms));
            const end = watchStalls({ memory: page.memory, at: placeSleeps(page),
                shown: ()=>frames, now: ()=>clock, work: limit=>app.debug.work(limit),
                say: line=>said.push(line), every: each=>{
                    look = each;
                    return ()=>{};
                } });
            const running = app.run().catch(()=>{});
            try
            {
                await until(async()=>(await ranOf(app, 'parent.exe') ?? 0) > PAST_MAKING,
                    'the child is made');
                await until(async()=>{
                    const ran = await ranOf(app, 'child.exe');
                    return does === 'is over' ? ran === null : (ran ?? 0) > 0;
                }, `the child ${does}`);
                pass(2000, true);
                pass(500);
                // Nobody else asks meanwhile: an executor tells where its time went since the last
                // asking, whoever's it was.
                await real(1000);
                pass(25, true);
                for (let waited = 0; said.length < 2 && waited < 10_000; waited += 50)
                {
                    await real(50);
                }
                assert.equal(said.length, 2);
                assert.doesNotMatch(said[1], /not measured/);
                assert.match(said[1], /parent\.exe[^:]*: [\d.]+ M instructions/);
                assert.equal(/child\.exe[^:]*: [\d.]+ M instructions/.test(said[1]),
                    does === 'works on', said[1]);
            }
            finally
            {
                end();
                await app.dispose();
                await running;
                await page.close();
            }
        });
    }
}
