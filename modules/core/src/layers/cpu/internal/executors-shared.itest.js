/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Code run on several executors is translated once (A296): the executors translate for
 * the process's shared layout and keep what they form in the process's store, so an
 * executor that runs code another has run takes its regions from there and forms none --
 * whatever native stack each thread has, which sets how deep its wasm calls may go
 * (`callDepth`): the process's thread here holds fewer than the worker's.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCorkHost } from './cork-host.js';
import { createBell, createRemoteExecutor } from './executor.js';
import * as engine from '../../../../../cork/src/index.js';
import { testAccount, testAccountCalls, testRun } from '../testing.fixture.js';

const ENGINE_URL = new URL('../../../../../cork/src/index.js', import.meta.url).href;
const FUNCTIONS = 0x50000;
const DRIVER = 0x40000;
const DATA = 0x30000;
const STACK = 0x300000;
const COUNT = 24;
const CORK = { hotThreshold: 4, wasmInterpreter: true, sliceMs: Infinity, bundleId: 'test' };
const CONFIG = {
    memoryBudget: testAccount(), memorySize: 4 << 20, trapPort: 0xb077, entryVector: 0x7000,
    initialStack: STACK, closedBelow: 0x10000, executors: 2, run: testRun };

/** @param {number} value */
const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];
const settle = ()=>new Promise(resolve=>setTimeout(resolve, 0));

/**
 * f_i: add eax, k; xor ebx, eax; add [ebp + 4 i], eax; ret
 * driver: mov ecx, rounds; L: call f_0; ...; call f_n; dec ecx; jnz L; hlt
 */
function program(){
    const functions = Array.from({ length: COUNT }, (_, i)=>({ at: FUNCTIONS + i * 0x40,
        code: [0x05, ...u32(i * 7919 + 3), 0x31, 0xc3, 0x01, 0x45, i * 4, 0xc3] }));
    const code = [0xb9, ...u32(20_000)];
    for (const one of functions)
    {
        code.push(0xe8, ...u32(one.at - (DRIVER + code.length + 5)));
    }
    code.push(0x49, 0x0f, 0x85, ...u32(5 - (code.length + 7)), 0xf4);
    return [...functions, { at: DRIVER, code }];
}

/** @param {any} host */
const begin = host=>{
    host.writeReg32('eax', 1);
    host.writeReg32('ebx', 2);
    host.writeReg32('ebp', DATA);
    host.writeReg32('esp', STACK);
    host.writeReg32('eip', DRIVER);
};

for (const worker of [false, true])
{
    test(`code one executor ran is taken from the store by another, which forms none of it,`
    + ` whatever stack each thread has${worker ? ', emitted on translation workers' : ''}`,
    async()=>{
        /** @type {Map<string, Uint8Array>} */
        const records = new Map();
        const store = {
            get: async(/** @type {string} */ key)=>records.get(key) ?? null,
            put: async(/** @type {string} */ key, /** @type {Uint8Array} */ bytes)=>{
                records.set(key, bytes);
            },
        };
        const process = createCorkHost({ ...CONFIG, engine,
            cork: { ...CORK, store, callDepth: 100, worker } });
        process.onTrap(()=>{});
        const remote = await createRemoteExecutor({
            storeFailed: (/** @type {string} */ detail)=>assert.fail(detail), run: testRun,
            account: testAccountCalls, host: process, index: 1, engineUrl: ENGINE_URL,
            config: { ...CONFIG, cork: { ...CORK, worker } }, store, bell: createBell(testRun) });
        try
        {
            for (const { at, code } of program())
            {
                process.writePhysical(at, new Uint8Array(code));
            }
            // The process's own executor runs it to the end, its regions stored.
            begin(process);
            for (let turn = 0; turn < 100_000 && !process.halted(); turn++)
            {
                process.runSlice(1000);
                await process.cork().translatePending();
                await settle();
            }
            assert.ok(process.halted());
            await process.cork().translatePending();
            await settle();
            const first = process.cork().diagnostics();
            assert.ok(first.missNoRecord > 0, 'the first formed them');
            assert.ok(records.size > 0, 'and stored them');
            // The other runs the same code from its start.
            remote.onBlock(()=>begin(process));
            remote.start(1000);
            for (let turn = 0; turn < 100_000; turn++)
            {
                const ended = remote.step();
                if (ended !== null)
                {
                    assert.equal(ended.fault, null);
                    if (ended.halted)
                    {
                        break;
                    }
                    remote.start(1000);
                }
                await settle();
            }
            const second = await remote.diagnostics();
            assert.ok(second);
            // A translator's batch keeps no region another of it has whole (`absorb`,
            // first-batch.js): the driver's loop, asked for by its head and by its start, is stored
            // by the start alone, and its head, come to first, is formed here. No function is.
            assert.ok(second.missNoRecord <= (worker ? 1 : 0), `the second formed ${
                second.missNoRecord} regions the first had stored (${second.cacheHits} taken`
                + ' from the store)');
            assert.ok(second.cacheHits > 0);
        }
        finally
        {
            await remote.close();
            // Its translation worker closed: one left open holds the test's process.
            await process.cork().flush();
        }
    });
}
