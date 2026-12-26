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
import { createCorkHost } from './cork-host.js';
import { createBell, createRemoteExecutor } from './executor.js';
import { FILL_TRAPS, Word, ringsBell } from './executor-channel.js';
import * as engine from '../../../../../cork/src/index.js';
import { testAccount, testAccountCalls, testRun } from '../testing.fixture.js';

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
        const remote = await createRemoteExecutor({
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
            // And which calls it waited for the process in.
            const { traps, answerWaitMs, awaited } = /** @type {any} */ (said).spent;
            assert.deepEqual(awaited.map((/** @type {any} */ one)=>[one.id, one.calls]).sort(),
                [[7, 2], [9, 1]]);
            assert.equal(traps, 3);
            const waited = awaited.reduce((/** @type {number} */ sum, /** @type {any} */ one)=>
                sum + one.ms, 0);
            assert.ok(Math.abs(waited - answerWaitMs) < 0.01, `${waited} of ${answerWaitMs} ms`);
            assert.ok(awaited.every((/** @type {any} */ one)=>one.longestMs <= one.ms));
            assert.equal(process.compiledModules(), 0, 'and none of it on the process\'s own');
        }
        finally
        {
            await remote.close();
        }
    });

test('a trap that only rings is answered where it is made: the process\'s bell rung and counted,'
    + ' zero in EAX, and the process never asked', async()=>{
    const process = createCorkHost({ ...CONFIG, engine });
    /** @type {number[]} */
    const asked = [];
    process.onTrap((/** @type {number} */ id)=>asked.push(id));
    const bell = createBell(testRun);
    bell.fillsBy(11);
    const remote = await createRemoteExecutor({
        storeFailed: (/** @type {string} */ detail)=>assert.fail(detail), run: testRun,
        account: testAccountCalls, host: process, index: 1, engineUrl: ENGINE_URL,
        config: CONFIG, bell });
    try
    {
        // mov ebx, 7; mov ecx, 50; L: mov dx, 0xb077; mov eax, 11; out dx, eax; add ebx, eax;
        // dec ecx; jnz L; then trap 9
        const ring = [0x66, 0xba, 0x77, 0xb0, 0xb8, 11, 0, 0, 0, 0xef, 0x01, 0xc3];
        process.writePhysical(CODE, Uint8Array.of(0xbb, 7, 0, 0, 0, 0xb9, 50, 0, 0, 0,
            ...ring, 0x49, 0x75, 0x100 - ring.length - 3, 0xb8, 9, 0, 0, 0, 0xef, 0xf4));
        remote.onBlock(()=>{
            process.writeReg32('esp', STACK);
            process.writeReg32('eip', CODE);
        });
        const rung = bell.rung();
        remote.start(10_000);
        for (let turn = 0; turn < 100_000 && !remote.step()?.halted; turn++)
        {
            await new Promise(resolve=>setTimeout(resolve, 0));
        }
        assert.deepEqual(asked, [9], 'the other trap alone');
        assert.equal(bell.filled(), 50);
        assert.ok(bell.rung() - rung >= 50, 'the slices\' ends ring it a few times more');
        remote.onBlock(()=>assert.equal(process.readReg32('ebx'), 7, 'zero answered each time'));
    }
    finally
    {
        await remote.close();
    }
});

test('the process asleep on its bell wakes as a program\'s thread rings, that thread running on and'
    + ' its slice with no end', { timeout: 20_000 }, async()=>{
    const process = createCorkHost({ ...CONFIG, engine });
    process.onTrap(()=>assert.fail('asked of the process'));
    const bell = createBell(testRun);
    bell.fillsBy(11);
    const remote = await createRemoteExecutor({
        storeFailed: (/** @type {string} */ detail)=>assert.fail(detail), run: testRun,
        account: testAccountCalls, host: process, index: 1, engineUrl: ENGINE_URL,
        config: CONFIG, bell });
    try
    {
        // M: mov ecx, 1,000,000; L: dec ecx; jnz L; the ring; jmp M
        process.writePhysical(CODE, Uint8Array.of(0xb9, 0x40, 0x42, 0x0f, 0, 0x49, 0x75, 0xfd,
            0x66, 0xba, 0x77, 0xb0, 0xb8, 11, 0, 0, 0, 0xef, 0xeb, 0xec));
        remote.onBlock(()=>{
            process.writeReg32('esp', STACK);
            process.writeReg32('eip', CODE);
        });
        remote.start(2_000_000_000);
        // Not rung, it slept through 999 of them, to the slice's end.
        let wakes = 0;
        for (let filled = 0; filled < 400; filled = bell.filled())
        {
            const seen = bell.rung();
            assert.equal(remote.step(), null, 'its slice goes on');
            if (bell.filled() === filled)
            {
                bell.wait(seen, 60_000);
                wakes++;
            }
        }
        assert.ok(wakes > 20, `${wakes} wakes for ${bell.filled()} rings`);
    }
    finally
    {
        await remote.close();
    }
});

test('no trap rings by a number of none, and more of them than there is room for are refused', ()=>{
    const bell = createBell(testRun);
    assert.equal(ringsBell(bell.words, 0), false);
    for (let id = 1; id <= FILL_TRAPS; id++)
    {
        assert.equal(ringsBell(bell.words, id), false);
        bell.fillsBy(id);
        assert.equal(ringsBell(bell.words, id), true);
    }
    assert.equal(ringsBell(bell.words, 0), false);
    assert.throws(()=>bell.fillsBy(99), /only ring/);
});
