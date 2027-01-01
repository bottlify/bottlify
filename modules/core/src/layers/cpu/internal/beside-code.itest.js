/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program that has settled is given no new code, though it keeps a variable on a page of its
 * functions and stores there now and then, or at every turn (`storedInto`, `storedBeside` of
 * cork's code-writes.js): on one executor and where the same functions run on two at once. What
 * it computes is what it computes interpreted, and a byte of a function patched between two
 * stores is what runs next.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as engine from '../../../../../cork/src/index.js';
import { testAccount, testAccountCalls, testRun } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';
import { createBell, createRemoteExecutor } from './executor.js';

const ENGINE_URL = new URL('../../../../../cork/src/index.js', import.meta.url).href;
/** Everything on one page: a driver for each executor, the variable, the functions. */
const PAGE = 0x50000, VARIABLE = PAGE + 0x100, FUNCTIONS = PAGE + 0x200, EACH = 0x40, MANY = 8;
const STACK = 0x300000;
/** @param {number} value */
const le = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];

/**
 * f_i: mov ecx, turns; L: add eax, k; xor ebx, eax; rol ebx, 3; dec ecx; jnz L; ret
 * driver: call each; inc dword [VARIABLE], where it stores; jmp to the first
 *
 * @param {32 | 64} bits @param {number} apart  instructions between two stores
 */
function programOf(bits, apart){
    const turns = Math.max(1, Math.round(apart / MANY / 5));
    const functions = Array.from({ length: MANY }, (_, i)=>({ at: FUNCTIONS + i * EACH,
        code: [0xb9, ...le(turns), 0x05, ...le(i * 77 + 1), 0x31, 0xc3, 0xc1, 0xc3, 3,
            0xff, 0xc9, 0x75, 0xf2, 0xc3] }));
    const driver = (/** @type {number} */ at, /** @type {boolean} */ stores)=>{
        const code = functions.flatMap((one, i)=>[0xe8, ...le(one.at - (at + i * 5 + 5))]);
        stores && code.push(0xff, 0x05, ...le(bits === 64
            ? VARIABLE - (at + code.length + 6) : VARIABLE));
        return { at, code: [...code, 0xe9, ...le(-code.length - 5)] };
    };
    return [...functions, driver(PAGE, true), driver(PAGE + 0x80, false)];
}

/** @param {32 | 64} bits @param {number} executors */
const configOf = (bits, executors)=>({ memoryBudget: testAccount(), memorySize: 4 << 20, bits,
    trapPort: 0xb077, entryVector: 0x7000, initialStack: STACK, executors,
    ...executors > 1 ? { run: testRun } : {} });
/** @type {any} */
const CORK = { clock: 'virtual', worker: false, sliceMs: Infinity, hotThreshold: 2,
    bundleId: 'test' };

/** @param {any} host @param {number} at @param {number} stack */
function begin(host, at, stack){
    ['eax', 'ebx', 'ecx', 'edx'].forEach(name=>host.writeReg32(name, 0));
    host.writeReg32('esp', stack);
    host.writeReg32('eip', at);
}
/** What was lost to writes so far, and made of. @param {any} figures */
const lost = ({ invalidations, volatilePages })=>({ invalidations, volatilePages });

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const executors of [1, 2])
    {
        for (const apart of [40, 1000, 30_000, 1_000_000])
        {
            test(`a store beside its code once in ${apart} instructions costs a program no code,`
                + ` ${bits}-bit, ${executors} executor(s)`, async()=>{
                const config = configOf(bits, executors);
                const host = createCorkHost({ ...config, engine, cork: CORK });
                host.onTrap(()=>{});
                programOf(bits, apart).forEach(({ at, code })=>
                    host.writePhysical(at, Uint8Array.from(code)));
                begin(host, PAGE, STACK);
                const remote = executors === 1 ? null : await createRemoteExecutor({
                    run: testRun, host, index: 1, account: testAccountCalls,
                    storeFailed: (/** @type {string} */ detail)=>assert.fail(detail),
                    engineUrl: ENGINE_URL, config: { ...config, cork: CORK }, store: null,
                    bell: createBell(testRun) });
                remote?.onBlock(()=>begin(host, PAGE + 0x80, STACK - 0x1000));
                /** Slices of both, the other's beside this one's. @param {number} count */
                const run = async count=>{
                    for (let slice = 0; slice < count; slice++)
                    {
                        remote?.start(1 << 20);
                        host.runSlice(1 << 20);
                        await host.cork().translatePending();
                        for (let ended = remote === null; !ended; ended = remote?.step() !== null)
                        {
                            await new Promise(resolve=>setTimeout(resolve, 0));
                        }
                    }
                };
                const all = async()=>[host.cork().diagnostics(),
                    ...remote ? [await remote.diagnostics()] : []].map(lost);
                try
                {
                    await run(40);
                    const before = await all();
                    const stored = host.readU32(VARIABLE);
                    await run(120);
                    assert.ok(host.readU32(VARIABLE) > stored, 'it stored meanwhile');
                    assert.deepEqual(await all(), before);
                    // Few enough to be found once: the first store, and the page left where they
                    // are dense.
                    before.forEach(one=>assert.ok(one.invalidations <= 3 * (MANY + 2)
                        && one.volatilePages <= (apart < 100 ? 1 : 0), JSON.stringify(before)));
                }
                finally
                {
                    await remote?.close();
                    host.dispose?.();
                }
            });
        }
    }
}

for (const worker of [false, true])
{
    test('code of another executor beside what the engine stores is made once and stays, emitted '
        + (worker ? 'on a translation worker' : 'there'), async()=>{
        const config = configOf(32, 2);
        const cork = { ...CORK, clock: 'host', worker };
        const host = createCorkHost({ ...config, engine, cork });
        host.onTrap(()=>{});
        programOf(32, 20_000).forEach(({ at, code })=>
            host.writePhysical(at, Uint8Array.from(code)));
        const remote = await createRemoteExecutor({ run: testRun, host, index: 1,
            account: testAccountCalls, engineUrl: ENGINE_URL, config: { ...config, cork },
            storeFailed: (/** @type {string} */ detail)=>assert.fail(detail), store: null,
            bell: createBell(testRun) });
        remote.onBlock(()=>begin(host, PAGE + 0x80, STACK - 0x1000));
        try
        {
            /** @type {any[]} */
            const seen = [];
            for (let slice = 0; slice < 900; slice++)
            {
                remote.start(1 << 18);
                for (let ended = false; !ended; ended = remote.step() !== null)
                {
                    // As an answer written while the other runs: the short way and the long.
                    host.storeWords(VARIABLE, 2, slice, slice, 0, 0)
                        || host.writeU32Data(VARIABLE, slice);
                    await new Promise(resolve=>setTimeout(resolve, 0));
                }
                slice % 300 === 299 && seen.push(await remote.diagnostics());
            }
            assert.ok(seen[2].regions > 0, 'and it is translated');
            assert.deepEqual(lost(seen[2]), lost(seen[1]));
            assert.ok(seen[2].invalidations <= 3 * (MANY + 2), JSON.stringify(seen.map(lost)));
        }
        finally
        {
            await remote.close();
            await host.cork().flush?.();
            host.dispose?.();
        }
    });
}

test('a function patched between two stores beside it runs as it is patched', async()=>{
    const programs = [true, false].map(translate=>{
        const host = createCorkHost({ ...configOf(32, 1), engine, cork: { ...CORK,
            ...translate ? {} : { translate: false } } });
        programOf(32, 2000).forEach(({ at, code })=>host.writePhysical(at, Uint8Array.from(code)));
        begin(host, PAGE, STACK);
        return host;
    });
    for (let round = 0; round < 60; round++)
    {
        for (const host of programs)
        {
            // The last of them one at a time, as a slice ends some past its budget.
            let left = 30_000;
            while (left > 0)
            {
                left -= host.runSlice(left > 100 ? left - 100 : left, left <= 100);
                await host.cork().translatePending();
            }
            // The number a function adds.
            host.writePhysical(FUNCTIONS + round % MANY * EACH + 6, Uint8Array.from(le(round)));
        }
        const [ours, model] = programs.map(host=>['eax', 'ebx', 'ecx', 'eip'].map(name=>
            host.readReg32(/** @type {'eax'} */ (name)) >>> 0));
        assert.deepEqual(ours, model, `round ${round}`);
    }
    assert.ok(programs[0].cork().diagnostics().storesKept > 100);
});
