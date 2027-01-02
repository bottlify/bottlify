/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What an executor's own translator and interpreters did is the process's to read, as what it
 * retired is, with no question asked across the link: a frame's record says by it why the frame
 * was long, on whichever executor the program's thread runs.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { createCorkHost, loadHostEngine } from './cork-host.js';
import { createBell, createRemoteExecutor } from './executor.js';
import { Word } from './executor-channel.js';
import { AWAITED_WORDS, awaitedAnswers } from './awaited-answers.js';
import * as engine from '../../../../../cork/src/index.js';
import { testAccount, testAccountCalls, testPageFile, testRun } from '../testing.fixture.js';

const ENGINE_URL = new URL('../../../../../cork/src/index.js', import.meta.url).href;
const CODE = 0x40000;
const STACK = 0x300000;
const CONFIG = { memoryBudget: testAccount(), memorySize: 4 << 20, trapPort: 0xb077,
    entryVector: 0x7000, initialStack: STACK, closedBelow: 0x10000, executors: 2, run: testRun,
    cork: { hotThreshold: 4, wasmInterpreter: true, sliceMs: Infinity, timings: true } };

test('an executor\'s modules, interpreted steps, time translating and exits are read as it runs',
    async()=>{
        const process = createCorkHost({ ...CONFIG, engine });
        process.onTrap(()=>{});
        /** `mov dx, 0xb077; mov eax, id; out dx, eax`. @param {number} id */
        const call = id=>[0x66, 0xba, 0x77, 0xb0, 0xb8, id, 0, 0, 0, 0xef];
        const shape = { memory: new SharedArrayBuffer((AWAITED_WORDS + 1) * 4), at: 0,
            count: AWAITED_WORDS };
        const remote = await createRemoteExecutor({ awaitedAnswers: shape,
            storeFailed: (/** @type {string} */ detail)=>assert.fail(detail), run: testRun,
            account: testAccountCalls, host: process, index: 1, engineUrl: ENGINE_URL,
            config: CONFIG, bell: createBell(testRun) });
        const kinds = [Word.INTERPRETED, Word.MODULES, Word.TRANSLATED, Word.EXITS];
        const work = ()=>kinds.map(kind=>remote.work(kind));
        try
        {
            assert.deepEqual(work(), [0, 0, 0, 0]);
            // Three calls; mov ecx, 300,000; L: add eax, ecx; dec ecx; jnz L; hlt
            process.writePhysical(CODE, Uint8Array.of(...call(7), ...call(9), ...call(7), 0xb9,
                0xe0, 0x93, 0x04, 0, 0x01, 0xc8, 0x49, 0x75, 0xfb, 0xf4));
            remote.onBlock(()=>{
                process.writeReg32('esp', STACK);
                process.writeReg32('eip', CODE);
            });
            remote.start(10_000);
            for (let turn = 0; turn < 100_000; turn++)
            {
                const ended = remote.step();
                if (ended?.halted)
                {
                    break;
                }
                if (ended !== null)
                {
                    remote.start(10_000);
                }
                await new Promise(resolve=>setTimeout(resolve, 0));
            }
            const [interpreted, modules, microseconds, exits] = work();
            const said = await remote.diagnostics();
            assert.ok(interpreted > 0 && interpreted <= remote.retired(), `${interpreted} steps`);
            assert.ok(modules > 0, 'the loop was translated there');
            assert.ok(microseconds > 0 && microseconds <= said?.translateMs * 1000 + 1,
                `${microseconds} us told, ${said?.translateMs} ms in its report`);
            assert.ok(exits >= 0);
            // And which calls it waited for the process in, with nothing asked of it.
            const { traps, answerWaitMs } = /** @type {any} */ (said).spent;
            const awaited = awaitedAnswers(shape).rows().filter(({ asked })=>asked >= 0);
            assert.deepEqual(awaited.map(({ asked, count })=>[asked, count]).sort(),
                [[7, 2], [9, 1]]);
            assert.equal(traps, 3);
            const waited = awaited.reduce((sum, { ms })=>sum + ms, 0);
            assert.ok(Math.abs(waited - answerWaitMs) < 0.01, `${waited} of ${answerWaitMs} ms`);
            assert.ok(awaited.every(({ ms, worstMs })=>worstMs <= ms));
            assert.equal(process.compiledModules(), 0, 'and none of it on the process\'s own');
        }
        finally
        {
            await remote.close();
        }
    });

test('an executor at work says what it interprets with nothing asked of it', async()=>{
    // A space's frames and the count lie in the run's memory each apart.
    const run = await createMemory({ memory: { hot: 64 << 20, limit: 128 << 20 }, threads: 4 });
    /** @type {any} */
    const config = { space: 2 ** 31, memorySize: 64 << 20, trapPort: 0xb077, entryVector: 0x7000,
        initialStack: STACK, executors: 2, memoryBudget: testAccount(), cork: {
            sliceMs: Infinity, hotThreshold: 64, interpretedBy: 0 } };
    await loadHostEngine({ ...config, engine, run });
    const process = createCorkHost({ ...config, engine, run, pageFile: testPageFile() });
    const remote = await createRemoteExecutor({ host: process, index: 1, engineUrl: ENGINE_URL,
        run, config, account: testAccountCalls, storeFailed: assert.fail });
    try
    {
        assert.equal(remote.brief(), null);
        assert.ok(process.back(CODE, CODE + 0x10000));
        // L: inc eax; jmp L
        process.writePhysical(CODE, Uint8Array.of(0x40, 0xeb, 0xfd));
        remote.onBlock(()=>void process.writeReg32('eip', CODE));
        remote.start(10_000);
        for (const until = performance.now() + 20_000; remote.brief() === null
            && performance.now() < until;)
        {
            remote.step() !== null && remote.start(10_000);
            await new Promise(resolve=>setTimeout(resolve, 0));
        }
        const { metCode, regionPace, interpreted, agoMs, spent } = remote.brief() ?? {};
        assert.ok(spent.slices > 0 && spent.wallMs > 3000);
        assert.ok(interpreted > 0 && regionPace.instructions > 0 && agoMs >= 0);
        assert.equal(metCode.ran, interpreted);
        // Its code translated, nothing comes by its event loop: 50 ms between turns, and not 4.
        // Where it waits for the process (`asyncWaits`) that is late, and not a turn it takes.
        const turns = spent.inChainYields + spent.turnsBetween;
        assert.ok(turns > 0 && turns < spent.wallMs / 20, `${turns} in ${spent.wallMs} ms`);
    }
    finally
    {
        await remote.close();
        run.close();
    }
});
