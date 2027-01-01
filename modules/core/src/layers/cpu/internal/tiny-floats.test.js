/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCorkHost } from './cork-host.js';
import * as engine from '../../../../../cork/src/index.js';
import { createBell, createRemoteExecutor } from './executor.js';
import { testAccount, testAccountCalls, testRun } from '../testing.fixture.js';

const CODE = 0x40000;
const WORD = 0x30000;
const IMAGE = 0x30200;
/** @param {number} value */
const le = value=>new Uint8Array([value & 0xff, value >> 8 & 0xff, value >> 16 & 0xff,
    value >>> 24]);
/** 1: inc eax; jmp 1b */
const ON = [0x40, 0xeb, 0xfd];

/** A host about to run `code`, with what it told. @param {number[]} code */
function hostOf(code){
    /** @type {string[]} */
    const told = [];
    const host = createCorkHost({ engine, memoryBudget: testAccount(), memorySize: 4 << 20,
        trapPort: 0xb077, entryVector: 0x7000, initialStack: 0x300000,
        onDeparture: (/** @type {string} */ detail)=>told.push(detail),
        cork: { hotThreshold: 2, clock: 'virtual', worker: false, sliceMs: Infinity } });
    host.writePhysical(CODE, new Uint8Array(code));
    host.writeReg32('eip', CODE);
    return { host, told, met: ()=>host.corkDiagnostics().tinyFloats };
}

/** ldmxcsr [WORD], or fxrstor [IMAGE], then on. */
const LOADS = [0x0f, 0xae, 0x15, ...le(WORD), ...ON];
const RESTORES = [0x0f, 0xae, 0x0d, ...le(IMAGE), ...ON];

test('each way to have SSE take the smallest numbers for zero is told once, and counted', ()=>{
    for (const [word, modes] of /** @type {[number, string][]} */ ([[0x9f80, 'FTZ'],
        [0x1fc0, 'DAZ'], [0x9fc0, 'FTZ and DAZ']]))
    {
        /** @type {[string, number[], (host: any) => void][]} */
        const ways = [['ldmxcsr', LOADS, host=>host.writePhysical(WORD, le(word))],
            ['fxrstor', RESTORES, host=>host.writePhysical(IMAGE + 24, le(word))],
            ['the host', ON, host=>host.writeMxcsr(word)]];
        for (const [way, code, ask] of ways)
        {
            const { host, told, met } = hostOf(code);
            ask(host);
            for (let slice = 0; slice < 5; slice++)
            {
                host.runSlice(1000);
            }
            assert.equal(told.length, 1, `${way}: ${told}`);
            assert.ok(told[0].includes(`(${modes})`), told[0]);
            const { at, ...rest } = met();
            assert.deepEqual(rest, { executor: 0, slices: 5, modes }, way);
            assert.ok(at >= CODE && at < CODE + 16, `${way} at ${at}`);
        }
    }
});

test('a program that asks for neither is not told of, whatever else the word says', ()=>{
    const { host, told, met } = hostOf(LOADS);
    // The masks, a rounding and every exception met.
    host.writePhysical(WORD, le(0x7fbf));
    host.runSlice(1000);
    assert.equal(host.readMxcsr(), 0x7fbf);
    assert.deepEqual(told, []);
    assert.equal(met().slices, 0);
});

test('another executor tells of it to the process, and counts its own', async()=>{
    const config = { memoryBudget: testAccount(), memorySize: 4 << 20, trapPort: 0xb077,
        entryVector: 0x7000, initialStack: 0x300000, executors: 2, run: testRun };
    const cork = { hotThreshold: 2, worker: false, bundleId: 'test', sliceMs: Infinity };
    /** @type {string[]} */
    const own = [];
    /** @type {string[]} */
    const told = [];
    const host = createCorkHost({ ...config, engine, cork,
        onDeparture: (/** @type {string} */ detail)=>own.push(detail) });
    host.onTrap(()=>{});
    const remote = await createRemoteExecutor({ run: testRun, host, index: 1,
        storeFailed: (/** @type {string} */ detail)=>assert.fail(detail),
        account: { ...testAccountCalls, departs: detail=>told.push(detail) },
        engineUrl: new URL('../../../../../cork/src/index.js', import.meta.url).href,
        config: { ...config, cork }, store: null, bell: createBell(testRun) });
    try
    {
        host.writePhysical(CODE, new Uint8Array(LOADS));
        host.writePhysical(WORD, le(0x9fc0));
        remote.onBlock(()=>host.writeReg32('eip', CODE));
        for (let slice = 0; slice < 2; slice++)
        {
            remote.start(1000);
            while (remote.step() === null)
            {
                await new Promise(resolve=>setTimeout(resolve, 0));
            }
        }
        assert.equal(told.length, 1, String(told));
        assert.match(told[0], /FTZ and DAZ.*executor 1/);
        assert.deepEqual(own, []);
        assert.equal((await remote.diagnostics())?.tinyFloats.slices, 2);
        assert.equal(host.corkDiagnostics().tinyFloats.slices, 0);
    }
    finally
    {
        await remote.close();
        host.dispose?.();
    }
});
