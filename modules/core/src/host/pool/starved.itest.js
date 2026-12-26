/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Threads that emit nothing themselves (`emitRust: 'alone'`) and a pool that takes a translator
 * back in quiet play: what turns hot after has one lent for it, on every thread that has some.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../cork/src/index-rust.js';
import { createCorkHost } from '../../layers/cpu/internal/cork-host.js';
import { testAccount, testRun } from '../../layers/cpu/testing.fixture.js';
import { openProcessWorker } from '../process-worker.js';
import { createTranslatorPool, portTranslator } from './pool.js';

const ENTRY_VECTOR = 0x7000;
const STACK = 0x800000;
const FIRST = 0x401000;
const LATER = 0x441000;

/** xor eax, eax; mov ecx, `rounds`; L: add eax, `by`; dec ecx; jnz L; hlt
 * @param {number} by */
const loop = by=>Uint8Array.of(0x31, 0xc0, 0xb9, 0x40, 0x0d, 3, 0, 0x83, 0xc0, by, 0x49, 0x75,
    0xfa, 0xf4);

async function threadOf(){
    const memory = await createMemory({ memory: { hot: 64 << 20 } });
    /** @type {string[]} */
    const losses = [];
    const host = createCorkHost({ memoryBudget: testAccount(), engine, space: 2 ** 31, run: memory,
        memorySize: 64 << 20, trapPort: 0xb077, entryVector: ENTRY_VECTOR, initialStack: STACK,
        onLoss: said=>void losses.push(said),
        cork: { bundleId: 'starved', hotThreshold: 2, hotDecay: 0, sliceMs: Infinity,
            hashSlots: 1 << 16, worker: true, translators: 0, emitRust: 'alone' } });
    host.back(0, 0x10000);
    host.back(0x400000, 0x450000);
    host.back(STACK - 0x10000, STACK);
    host.writePhysical(FIRST, loop(3));
    host.writePhysical(LATER, loop(5));
    host.writePhysical(ENTRY_VECTOR, Uint8Array.of(0, 0x10, 0x40, 0));
    /** @type {Map<number, any>} */
    const lent = new Map();
    return { host, memory, losses, lent,
        regions: ()=>/** @type {any} */ (host.cork().diagnostics()).regions,
        /** @type {import('./pool.js').PoolProcess} */
        reach: {
            lend: (port, token)=>{
                lent.set(token, portTranslator(port));
                host.cork().attachTranslator?.(lent.get(token));
            },
            recall: token=>{
                host.cork().detachTranslator?.(lent.get(token));
                lent.delete(token);
            },
            demand: ()=>host.cork().translatedHere?.() ?? 0,
        },
        /** One slice of the loop at `at`, begun again where it ended. @param {number} at */
        slice(at){
            // The first slice enters the program at its vector, whatever EIP was.
            const eip = host.readReg32('eip') >>> 0;
            if (eip !== 0 && (host.halted() || eip < at || eip > at + 0x20))
            {
                host.writeReg32('eip', at);
            }
            host.runSlice(20_000);
            host.formPending();
        } };
}

test('what turns hot after a rest is translated, on each of two threads',
    { timeout: 60_000 }, async()=>{
        const url = engine.translatorWorkerUrl('alone');
        assert.ok(url);
        let clock = 0;
        const pool = createTranslatorPool({ open: ()=>openProcessWorker(url), perProcess: 1,
            capacity: 1, run: testRun, now: ()=>clock, windowMs: 1e9 });
        const threads = [await threadOf(), await threadOf()];
        /** @param {() => boolean} done @param {() => void} step @param {string} what
         * @param {number} [ms]  a step's on the pool's clock */
        const until = async(done, step, what, ms = 1)=>{
            for (let i = 0; !done(); i++)
            {
                assert.ok(i < 400, what);
                step();
                clock += ms;
                pool.tick();
                await new Promise(resolve=>setTimeout(resolve, 5));
            }
        };
        try
        {
            await Promise.all(threads.map((one, i)=>pool.addProcess(i + 1, one.reach)));
            await until(()=>threads.every(one=>one.regions() > 0),
                ()=>threads.forEach(one=>one.slice(FIRST)), 'the first loop is translated');
            await until(()=>threads.every(one=>one.lent.size === 0), ()=>{},
                'both rest, their translators taken back', 500);
            const before = threads.map(one=>one.regions());
            await until(()=>threads.every((one, i)=>one.regions() > before[i]),
                ()=>threads.forEach(one=>one.slice(LATER)), 'the second is, by one lent again');
            for (const one of threads)
            {
                const { times, ms, longestMs } = /** @type {any} */ (
                    one.host.cork().diagnostics()).noTranslator;
                assert.equal(/** @type {any} */ (one.host.cork().diagnostics()).refused?.batch
                    ?? 0, 0, 'no module refused');
                assert.ok(times > 0 && longestMs > 0 && ms >= longestMs, 'the wait is told');
            }
            assert.deepEqual(threads.flatMap(one=>one.losses), []);
        }
        finally
        {
            pool.removeProcess(1);
            pool.removeProcess(2);
            threads.forEach(one=>one.host.cork().dispose?.());
            await pool.dispose();
            threads.forEach(one=>one.memory.close());
        }
    });
