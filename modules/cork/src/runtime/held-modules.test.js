/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The modules translated code is held in, by heat. A relink puts the regions
 * run lately apart from the rest (`relinkCold`). Past a
 * ceiling (`cacheBytes`) the modules gone longest without running are let go
 * and brought back from the store when asked for. Each runs as the program
 * runs without it: the same registers and memory.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ownLayout, pagesFor, tablesSize } from './layout.js';
import { createCorkRuntime } from './runtime.js';
import { memoryTranslationStore } from './cache.js';
import { relinkBatch } from './emit-built.js';
import { features as probeFeatures } from '../wasm/features.js';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { piece, random } from '../testing/seeded-pieces.js';

/** Why a test of the entry hash cannot run here. */
const NO_TAIL_CALLS = 'this host\'s wasm has no tail calls: every region leaves for the host'
    + ' and there is no entry hash';

/** A machine of 4 MiB with cork's own layout and a runtime over it.
 * @param {Record<string, unknown>} config @param {() => number} [now]  the runtime's clock
 * @param {32 | 64} [bits] */
function machine(config, now = undefined, bits = 32){
    const layout = ownLayout({ bits, ramSize: 4 << 20, hashSlots: 1 << 16 });
    const memory = new WebAssembly.Memory({ initial: pagesFor(layout, tablesSize(layout)) });
    const bytes = ()=>new Uint8Array(memory.buffer);
    const view = ()=>new DataView(memory.buffer);
    view().setUint8(layout.x87Empty, 0xff);
    view().setUint16(layout.x87Control, 0x37f, true);
    const runtime = createCorkRuntime({
        memory, layout, config,
        read: address=>bytes()[layout.ramBase + address],
        imports: { trap: ()=>0, rdtsc: ()=>0 },
        ...now ? { now } : {},
    });
    return {
        runtime,
        /** @param {number} at @param {number[]} code */
        write(at, code){
            bytes().set(code, layout.ramBase + at);
        },
        /** @param {number} at @param {number} length */
        read(at, length){
            return [...bytes().subarray(layout.ramBase + at, layout.ramBase + at + length)];
        },
        /** @param {number} index @param {number} value */
        setReg(index, value){
            view().setUint32(layout.regs + index * 4, value >>> 0, true);
        },
        /** @param {number} index */
        reg(index){
            return view().getUint32(layout.regs + index * 4, true);
        },
        eip(){
            return view().getUint32(layout.eip, true);
        },
    };
}

/** @param {number} value */
const le32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];
/** `call target` placed at `at`. @param {number} at @param {number} target */
const call = (at, target)=>[0xe8, ...le32(target - (at + 5))];
const turn = ()=>new Promise(resolve=>setTimeout(resolve, 5));
/** @param {ReturnType<typeof machine>} m */
const diagnostics = m=>/** @type {any} */ (m.runtime.diagnostics());

/**
 * Translates until the condition holds, the worker and the store answering on
 * their own turns.
 * @param {ReturnType<typeof machine>} m @param {() => boolean} done
 */
async function until(m, done){
    while (!done())
    {
        await m.runtime.translatePending();
        await turn();
    }
    assert.ok(done(), 'the translator answered');
}

/** @param {ReturnType<typeof machine>} m */
async function untilWorkerLoaded(m){
    while (diagnostics(m).worker !== 'ready')
    {
        await turn();
    }
    assert.equal(diagnostics(m).worker, 'ready', 'the worker loaded');
}

/**
 * Runs from `at` to its halt, as the engine's slices do: each exit entered
 * again where it left, an address with no entry translated first -- or
 * brought back from the store -- and the translator given its turn between
 * slices, where a module may be let go.
 *
 * @param {ReturnType<typeof machine>} m @param {number} at
 * @param {{ budget?: number, turns?: boolean, held?: number[] }} [options]  turns: the
 *     translator has one after each slice; held: each slice's `heldBytes` after it, whose
 *     reading walks the machine's frame table and is milliseconds a slice
 */
async function runToHalt(m, at, { budget = 1_000_000, held, turns = held !== undefined } = {}){
    let eip = at;
    for (let slices = 0; slices < 1_000_000; slices++)
    {
        if (m.runtime.entryOf(eip) < 0)
        {
            m.runtime.noteHot(eip, 0, 64);
            await until(m, ()=>m.runtime.entryOf(eip) >= 0);
        }
        const exit = m.runtime.run(m.runtime.entryOf(eip), budget);
        if (exit.kind === 'halt')
        {
            return slices;
        }
        assert.ok(exit.kind === 'untranslated' || exit.kind === 'budget', exit.kind);
        eip = m.eip();
        if (turns)
        {
            await m.runtime.translatePending();
        }
        held?.push(diagnostics(m).heldBytes);
    }
    assert.fail('the program halted');
}

test('a relink puts the regions entered lately in one module and the rest in small ones',
    async t=>{
        if (!probeFeatures().tailCalls)
        {
            t.skip(NO_TAIL_CALLS);
            return;
        }
        // The loop and its callee each in a batch of its own with stubs never
        // run, eight regions in four batches: the relink after them puts the
        // two that ran into one module and the six stubs into three of two.
        const LOOP = 0x2000;
        const F = 0x3000;
        const m = machine({ leafCalls: false, dispatch: true, worker: true, callReturn: false,
            crossTailCalls: false, batchRegions: 2, maxBatchRegions: 2, relinkRegions: 8,
            relinkCold: 2, relinkAfter: 8, mergeAfter: 0, relinkQuiet: 0 });
        try
        {
            m.write(LOOP, [0xb9, ...le32(1000), ...call(LOOP + 5, F), 0x49, 0x75, 0xf8, 0xf4]);
            m.write(F, [0x42, 0xc3]);
            const stubs = [0, 1, 2, 3, 4, 5].map(i=>0x4000 + i * 0x10);
            stubs.forEach(at=>m.write(at, [0xc3]));
            await untilWorkerLoaded(m);
            const batches = [[F, stubs[0]], [LOOP, stubs[1]], stubs.slice(2, 4), stubs.slice(4)];
            for (const batch of batches)
            {
                // The loop and its callee run before the last batch, so the
                // relink it starts finds them entered.
                if (batch[0] === stubs[4])
                {
                    m.setReg(4, 0x80000);
                    await runToHalt(m, LOOP);
                    assert.equal(diagnostics(m).crossingsAll, 2000);
                }
                batch.forEach(at=>m.runtime.noteHot(at, 0, 64));
                await until(m, ()=>batch.every(at=>m.runtime.entryOf(at) >= 0));
            }
            await until(m, ()=>(diagnostics(m).relinked ?? 0) >= 8);
            const d = diagnostics(m);
            assert.equal(d.relinks, 1);
            assert.equal(d.heldModules, 4, 'the two that ran in one, the stubs in three');
            await until(m, ()=>diagnostics(m).relinkWave.regions > 0);
            const { from, most, after, ...left } = diagnostics(m).relinkWave;
            assert.deepEqual(left, { regions: 8, modules: 4, mixed: 2 });
            const { bytes, idleBytes, ...took } = d.relinkTook;
            assert.deepEqual(took, { modules: 4, regions: 8, idleRegions: 6, idleModules: 2 });
            assert.ok(idleBytes > 0 && idleBytes < bytes, `${idleBytes} ${bytes}`);
            assert.ok(from > 0 && most > from && after < most, `${from} ${most} ${after}`);
            const before = d.crossingsAll;
            m.setReg(2, 0);
            m.setReg(4, 0x80000);
            await runToHalt(m, LOOP);
            assert.equal(m.reg(2), 1000);
            assert.equal(diagnostics(m).crossingsAll - before, 0,
                'the loop and its callee together');
        }
        finally
        {
            await m.runtime.flush();
        }
    });

test('a relink keeps what ran lately apart from what did not, which then goes for being cold',
    async()=>{
        let now = 0;
        const m = machine({ batchRegions: 2, maxBatchRegions: 2, relinkAfter: 5, relinkCold: 2,
            relinkQuiet: 1_000_000, enteredMs: 1000, coldMs: 2 }, ()=>now);
        const LOOP = 0x2000, OLD = [0x4000, 0x5000], LATE = [0x6000, 0x7000];
        // mov ecx, 50000; add eax, 1; sub ecx, 1; jnz; hlt
        m.write(LOOP, [0xb9, ...le32(50_000), 0x83, 0xc0, 1, 0x83, 0xe9, 1, 0x75, 0xf8, 0xf4]);
        [...OLD, ...LATE].forEach(at=>m.write(at, [0xf4]));
        const run = (/** @type {number} */ at)=>
            assert.equal(m.runtime.run(m.runtime.entryOf(at), 1_000_000).kind, 'halt');
        // One of each in a module: a load's code, and what is met now and then.
        for (const pair of [[LOOP], [OLD[0], LATE[0]], [OLD[1], LATE[1]]])
        {
            pair.forEach(at=>m.runtime.noteHot(at, 0, 64));
            await until(m, ()=>pair.every(at=>m.runtime.entryOf(at) >= 0));
        }
        OLD.forEach(run);
        for (let window = 0; window < 4; window++)
        {
            now += 1001;
            await m.runtime.translatePending();
        }
        LATE.forEach(run);
        for (let frame = 0; frame < 80; frame++)
        {
            run(LOOP);
            if (diagnostics(m).relinks > 0)
            {
                LATE.forEach(run);
            }
            await m.runtime.translatePending();
        }
        assert.equal(diagnostics(m).relinks, 1);
        assert.deepEqual([...LATE, ...OLD].map(at=>m.runtime.entryOf(at) >= 0),
            [true, true, false, false]);
    });

test('a gathered module with many functions no region has is built again without them, and only it',
    async t=>{
        if (!probeFeatures().tailCalls)
        {
            t.skip(NO_TAIL_CALLS);
            return;
        }
        const LOOP = 0x60000, FUNCTIONS = 60, WRITTEN = 24;
        const at = (/** @type {number} */ k)=>0x4000 + (k << 12);
        /** @type {number[]} */
        const bytes = [];
        for (const deadShare of [0, 0.25])
        {
            const m = machine({ store: memoryTranslationStore(), worker: true, relinkUnrun: true,
                batchRegions: 8, maxBatchRegions: 8, relinkAfter: 1, relinkQuiet: 0,
                relinkPauseMs: 0, deadShare });
            try
            {
                // mov eax, k; hlt, each on a page of its own.
                const all = Array.from({ length: FUNCTIONS }, (_, k)=>k);
                all.forEach(k=>m.write(at(k), [0xb8, ...le32(k), 0xf4]));
                await untilWorkerLoaded(m);
                all.forEach(k=>m.runtime.noteHot(at(k), 0, 64));
                const there = (/** @type {number} */ k)=>m.runtime.entryOf(at(k)) >= 0;
                await until(m, ()=>all.every(there)
                    && (diagnostics(m).relinked ?? 0) >= FUNCTIONS);
                assert.equal(diagnostics(m).heldFunctions, FUNCTIONS);
                for (const k of all.slice(0, WRITTEN))
                {
                    m.write(at(k), [0xb8, ...le32(k + 1), 0xf4]);
                    m.runtime.codeWritten(at(k), 6);
                }
                assert.equal(diagnostics(m).heldFunctions, FUNCTIONS, 'their functions stay');
                // mov ecx, n; L: dec ecx; jnz L; hlt: a look comes once in so much work.
                m.write(LOOP, [0xb9, ...le32(5e7), 0x49, 0x75, 0xfd, 0xf4]);
                m.runtime.noteHot(LOOP, 0, 64);
                await until(m, ()=>m.runtime.entryOf(LOOP) >= 0);
                m.runtime.run(m.runtime.entryOf(LOOP), 2e8);
                for (let turns = 0; turns < 40; turns++)
                {
                    await m.runtime.translatePending();
                    await turn();
                }
                const { lightened: { steps, regions, dead, idle }, heldFunctions,
                    heldBytes } = diagnostics(m);
                // Those written are translated again, in a module of their own.
                assert.deepEqual({ steps, regions, dead, idle }, deadShare > 0
                    ? { steps: 1, regions: FUNCTIONS - WRITTEN, dead: WRITTEN, idle: 0 }
                    : { steps: 0, regions: 0, dead: 0, idle: 0 });
                assert.equal(heldFunctions, FUNCTIONS + 1 + (deadShare > 0 ? 0 : WRITTEN));
                bytes.push(heldBytes);
                for (const k of all.slice(WRITTEN))
                {
                    assert.equal(m.runtime.run(m.runtime.entryOf(at(k)), 100).kind, 'halt');
                    assert.equal(m.reg(0), k);
                }
            }
            finally
            {
                await m.runtime.flush();
            }
        }
        assert.ok(bytes[1] < bytes[0], `${bytes} bytes held`);
    });

for (const bits of /** @type {const} */ ([32, 64]))
{
    test('what runs of a module most of which does not is gathered into another and the module let'
        + ` go, the rest back when asked for: ${bits} bits`, async t=>{
        if (!probeFeatures().tailCalls)
        {
            t.skip(NO_TAIL_CALLS);
            return;
        }
        const LOOP = 0x60000, FUNCTIONS = 60, RUNNING = 6;
        const at = (/** @type {number} */ k)=>0x4000 + (k << 12);
        const all = Array.from({ length: FUNCTIONS }, (_, k)=>k);
        let clock = 0;
        /** @type {{ bytes: number, functions: number }[]} */
        const held = [];
        for (const idleShare of [0, 0.6])
        {
            const m = machine({ store: memoryTranslationStore(), worker: true, idleShare,
                batchRegions: FUNCTIONS, maxBatchRegions: FUNCTIONS, relinkAfter: 0,
                relinkQuiet: 0, relinkPauseMs: 0, moduleBytes: 0, coldMs: 60, enteredMs: 1000 },
            ()=>clock, bits);
            const run = (/** @type {number} */ k)=>{
                assert.equal(m.runtime.run(m.runtime.entryOf(at(k)), 100).kind, 'halt');
                assert.equal(m.reg(0), k + 1);
            };
            const there = (/** @type {number} */ k)=>m.runtime.entryOf(at(k)) >= 0;
            try
            {
                // mov eax, k + 1; hlt, each on a page of its own.
                all.forEach(k=>m.write(at(k), [0xb8, ...le32(k + 1), 0xf4]));
                // mov ecx, n; L: dec ecx; jnz L; hlt: work, by which a module ages.
                m.write(LOOP, [0xb9, ...le32(5e6), 0xff, 0xc9, 0x75, 0xfc, 0xf4]);
                await untilWorkerLoaded(m);
                [...all.map(at), LOOP].forEach(eip=>m.runtime.noteHot(eip, 0, 64));
                await until(m, ()=>all.every(there) && m.runtime.entryOf(LOOP) >= 0);
                all.forEach(run);
                for (let turns = 0; turns < 60; turns++)
                {
                    clock += 500;
                    m.runtime.run(m.runtime.entryOf(LOOP), 2e8);
                    all.slice(0, RUNNING).forEach(run);
                    await m.runtime.translatePending();
                    await turn();
                }
                const { heldFunctions, heldBytes,
                    lightened: { steps, regions, dead, idle } } = diagnostics(m);
                held.push({ bytes: heldBytes, functions: heldFunctions });
                assert.deepEqual({ steps, regions, dead, idle }, idleShare > 0
                    ? { steps: 1, regions: RUNNING,
                        dead: FUNCTIONS - RUNNING, idle: FUNCTIONS - RUNNING }
                    : { steps: 0, regions: 0, dead: 0, idle: 0 });
                assert.deepEqual(all.map(there), all.map(k=>idleShare === 0 || k < RUNNING));
                all.slice(RUNNING).forEach(k=>m.runtime.noteHot(at(k), 0, 64));
                await until(m, ()=>all.every(there));
                all.forEach(run);
            }
            finally
            {
                await m.runtime.flush();
            }
        }
        assert.deepEqual(held.map(one=>one.functions), [FUNCTIONS + 1, RUNNING + 1]);
        assert.ok(held[1].bytes < held[0].bytes / 3, `${held[1].bytes} of ${held[0].bytes} bytes`);
    });
}

// A pool takes its translator back from a program that makes no new code: `lent` has none until
// it is asked for.
/** A translator a pool lends, that answers each batch at once. */
function answering(){
    /** @type {(data: any) => void} */
    let heard = ()=>{};
    return {
        /** @param {any} message */
        post({ id, ready, relink, layout, features, options }){
            setTimeout(()=>heard(ready === true ? { ready: true }
                : { id, compiled: null, batch: relinkBatch(relink, layout, features, options) }),
            0);
        },
        /** @param {(data: any) => void} listener */
        onMessage(listener){ heard = listener; },
        onLost(){},
        terminate(){},
    };
}

for (const { coldWaits, lent } of [{ coldWaits: false, lent: false },
    { coldWaits: true, lent: false }, { coldWaits: false, lent: true }])
{
    const how = (coldWaits ? ' nor let go as cold' : '')
        + `, and once it stays with what it has it is${lent ? ', by a translator asked for' : ''}`;
    test(`while the program reaches new code nothing is gathered${how}`, async t=>{
        if (!probeFeatures().tailCalls)
        {
            t.skip(NO_TAIL_CALLS);
            return;
        }
        const LOOP = 0x1000, EACH = 20, ROUNDS = 12;
        const at = (/** @type {number} */ k)=>0x4000 + (k << 8);
        let clock = 0;
        const m = machine({ store: memoryTranslationStore(), worker: true, idleShare: 0.6,
            coldWaits, ...lent ? { translators: 0 } : {},
            relinkAfter: 0, relinkQuiet: 0, relinkPauseMs: 0, moduleBytes: 0, coldMs: 60,
            enteredMs: 500 },
        ()=>clock);
        const adapter = answering();
        const steps = ()=>diagnostics(m).lightened.steps;
        const cold = ()=>diagnostics(m).evictedCold;
        /** A stretch of 20 ms of work, and what the program does in every one. */
        const stretch = async()=>{
            clock += 500;
            m.runtime.run(m.runtime.entryOf(LOOP), 2e8);
            m.runtime.run(m.runtime.entryOf(at(0)), 100);
            await m.runtime.translatePending();
            await turn();
        };
        try
        {
            // mov ecx, n; L: dec ecx; jnz L; hlt
            m.write(LOOP, [0xb9, ...le32(1e7), 0xff, 0xc9, 0x75, 0xfc, 0xf4]);
            await (lent ? m.runtime.attachTranslator?.(adapter) : untilWorkerLoaded(m));
            m.runtime.noteHot(LOOP, 0, 64);
            await until(m, ()=>m.runtime.entryOf(LOOP) >= 0);
            for (let round = 0; round < ROUNDS; round++)
            {
                const fresh = Array.from({ length: EACH }, (_, k)=>at(round * EACH + k));
                fresh.forEach(eip=>m.write(eip, [0xb8, ...le32(eip), 0xf4]));
                fresh.forEach(eip=>m.runtime.noteHot(eip, 0, 64));
                await until(m, ()=>fresh.every(eip=>m.runtime.entryOf(eip) >= 0));
                await stretch();
                assert.equal(steps(), 0, `round ${round}: new code comes still`);
                assert.ok(!coldWaits || cold() === 0, `round ${round}: ${cold()} let go`);
            }
            if (lent)
            {
                m.runtime.detachTranslator?.(adapter);
                const asked = m.runtime.translatedHere?.() ?? 0;
                for (let turns = 0; turns < 60 && m.runtime.translatedHere?.() === asked; turns++)
                {
                    await stretch();
                }
                assert.ok((m.runtime.translatedHere?.() ?? 0) > asked, 'one is asked for');
                assert.equal(steps(), 0, 'and waited for');
                m.runtime.attachTranslator?.(answering());
            }
            for (let turns = 0; turns < 60 && (steps() === 0 || cold() === 0); turns++)
            {
                await stretch();
            }
            assert.ok(steps() > 0 && cold() > 0, `settled: ${steps()} steps, ${cold()} let go`);
        }
        finally
        {
            await m.runtime.flush();
        }
    });
}

test('a relink lets go to the store what no entry ever reached, and it comes back when asked for',
    async t=>{
        if (!probeFeatures().tailCalls)
        {
            t.skip(NO_TAIL_CALLS);
            return;
        }
        const LOOP = 0x2000, F = 0x3000, STUBS = [0x4000, 0x4010, 0x4020];
        for (const relinkUnrun of [false, true])
        {
            const m = machine({ store: memoryTranslationStore(), leafCalls: false, worker: true,
                batchRegions: 5, maxBatchRegions: 5, relinkAfter: 1, relinkQuiet: 1000,
                relinkUnrun });
            try
            {
                m.write(LOOP, [0xb9, ...le32(1000), ...call(LOOP + 5, F), 0x49, 0x75, 0xf8, 0xf4]);
                m.write(F, [0x42, 0xc3]);
                STUBS.forEach(at=>m.write(at, [0x42, 0xf4]));
                await untilWorkerLoaded(m);
                [LOOP, F, ...STUBS].forEach(at=>m.runtime.noteHot(at, 0, 64));
                const there = (/** @type {number} */ at)=>m.runtime.entryOf(at) >= 0;
                await until(m, ()=>[LOOP, F, ...STUBS].every(there));
                m.setReg(4, 0x80000);
                await runToHalt(m, LOOP);
                await until(m, ()=>(diagnostics(m).relinked ?? 0) >= (relinkUnrun ? 5 : 2));
                assert.deepEqual(STUBS.map(there), STUBS.map(()=>relinkUnrun));
                assert.equal(diagnostics(m).unrunLetGo, relinkUnrun ? 0 : 3);
                assert.ok(there(LOOP) && there(F));
                const { cacheHits } = diagnostics(m);
                m.runtime.noteHot(STUBS[1], 0, 64);
                await until(m, ()=>there(STUBS[1]));
                assert.equal(diagnostics(m).cacheHits, cacheHits + (relinkUnrun ? 0 : 1));
                m.setReg(2, 0);
                await runToHalt(m, STUBS[1]);
                assert.equal(m.reg(2), 1);
            }
            finally
            {
                await m.runtime.flush();
            }
        }
    });

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const visits of [1, 3])
    {
        test(`a relink separates load code from loops (load entries = ${visits}), ${bits}-bit`,
            async()=>{
                // A short quiet period catches a single visit. A long one outlasts the load.
                const m = machine({ batchRegions: 2, maxBatchRegions: 2, relinkAfter: 4,
                    relinkQuiet: visits === 1 ? 200_000 : 1_500_000, coldMs: 1 }, undefined, bits);
                const loops = [0x2000, 0x3000];
                const load = [0x4000, 0x5000];
                for (const [i, loop] of loops.entries())
                {
                    // mov ecx, 10000; add eax, 1; sub ecx, 1; jnz; hlt
                    m.write(loop, [0xb9, ...le32(10_000), 0x83, 0xc0, 1, 0x83, 0xe9, 1,
                        0x75, 0xf8, 0xf4]);
                    m.write(load[i], [0xf4]);
                    m.runtime.noteHot(loop, 0, 64);
                    m.runtime.noteHot(load[i], 0, 64);
                    assert.equal(await m.runtime.translatePending(), 2);
                    for (let j = 0; j < visits; j++)
                    {
                        assert.equal(m.runtime.run(m.runtime.entryOf(load[i]), 100).kind, 'halt');
                    }
                }
                for (let frame = 0; frame < 60; frame++)
                {
                    for (const at of loops)
                    {
                        assert.equal(m.runtime.run(m.runtime.entryOf(at), 100_000).kind, 'halt');
                    }
                    await m.runtime.translatePending();
                }
                assert.equal(m.reg(0), 1_200_000);
                assert.equal(diagnostics(m).relinks, 1);
                assert.equal(diagnostics(m).heldModules, 1, 'both loops together');
                assert.ok(load.every(at=>m.runtime.entryOf(at) < 0), 'load code let go');
                assert.equal(diagnostics(m).evictedCold, 1);
            });
    }
}

/**
 * A seeded program of small functions a driver calls in a seeded order, each
 * function translated in a module of its own, run with a ceiling on what is
 * held: what it leaves, the most held at any slice, and the runtime's counts.
 *
 * @param {number} seed @param {Record<string, unknown>} config
 */
async function ceilingRun(seed, config){
    const next = random(seed);
    const DRIVER = 0x2000;
    const FUNCTIONS = 0x3000;
    const DATA = 0x9000;
    const count = 8 + Math.floor(next() * 8);
    const m = machine({ leafCalls: false, batchRegions: 1, maxBatchRegions: 1, relinkAfter: 0,
        store: memoryTranslationStore(), bundleId: 'test', ...config });
    try
    {
        // f_i: add eax, k; xor ebx, eax; add [DATA + 4 i], eax; ret
        const functions = Array.from({ length: count }, (_, i)=>{
            const at = FUNCTIONS + i * 0x40;
            m.write(at, [0x05, ...le32(Math.floor(next() * 2 ** 32)), 0x31, 0xc3,
                0x01, 0x05, ...le32(DATA + i * 4), 0xc3]);
            return at;
        });
        // mov ecx, rounds; L: call f_s0; ...; dec ecx; jnz L; hlt
        const order = Array.from({ length: 6 + Math.floor(next() * 10) },
            ()=>functions[Math.floor(next() * count)]);
        const code = [0xb9, ...le32(10 + Math.floor(next() * 20))];
        for (const target of order)
        {
            code.push(...call(DRIVER + code.length, target));
        }
        code.push(0x49, 0x0f, 0x85, ...le32(5 - (code.length + 7)), 0xf4);
        m.write(DRIVER, code);
        for (const at of [...functions, DRIVER])
        {
            m.runtime.noteHot(at, 0, 64);
            await until(m, ()=>m.runtime.entryOf(at) >= 0);
        }
        m.setReg(4, 0x80000);
        /** @type {number[]} */
        const held = [];
        await runToHalt(m, DRIVER, { held, budget: 200 });
        const d = diagnostics(m);
        return { state: [m.reg(0), m.reg(1), m.reg(3), m.reg(4), ...m.read(DATA, count * 4)],
            most: Math.max(...held), evictions: d.evictions, broughtBack: d.broughtBack,
            from: d.returns.from, heldBytes: d.heldBytes, heldModules: d.heldModules,
            overdrawnBytes: d.overdrawnBytes };
    }
    finally
    {
        await m.runtime.flush();
    }
}

/** @type {[number, Record<string, boolean>][]} */
const CEILING_RUNS = [[61, {}], [62, {}], [63, { callReturn: false }],
    [64, { dispatch: true, crossTailCalls: false }],
    [65, { dispatch: true, crossTailCalls: false, callReturn: false }],
    [66, { crossTailCalls: false }]];
for (const [seed, mode] of CEILING_RUNS)
{
    test(`a program run under a ceiling a few modules high, its modules let go and brought back`
        + ` all the time, runs as it does without one (seed ${seed}, ${JSON.stringify(mode)})`,
    async t=>{
        if (mode.crossTailCalls === false && !probeFeatures().tailCalls)
        {
            t.skip(NO_TAIL_CALLS);
            return;
        }
        const free = await ceilingRun(seed, { ...mode, cacheBytes: 0 });
        assert.equal(free.evictions, 0);
        // Room for five modules of the size they are on average: the driver's loop of calls,
        // each return address copied for a return come back from outside, is two to four of
        // them, and one module larger than the ceiling is held alone (`makeRoom`).
        const cacheBytes = Math.ceil(5 * free.heldBytes / free.heldModules);
        const held = await ceilingRun(seed, { ...mode, cacheBytes });
        assert.deepEqual(held.state, free.state, 'the same registers and memory');
        assert.ok(held.most <= cacheBytes, `held ${held.most} of ${cacheBytes}`);
        assert.ok(held.evictions > 10, `${held.evictions} modules let go`);
        assert.ok(held.broughtBack > 10, `${held.broughtBack} regions brought back`);
        assert.equal(held.from.formed, 0, 'from the store, not translated again');
    });
}

/**
 * Two functions of a module each, both run in one window and `used` alone in the next, then a
 * third, `late`, with room for two: which are held then. `used` was made first, so where the
 * marks do not tell them apart it is the one to go.
 *
 * @param {(bound: number) => Record<string, unknown>} boundOf  the bound, as a setting
 * @param {number} bound
 */
async function thirdOverRoomForTwo(boundOf, bound){
    let clock = 0;
    const m = machine({ batchRegions: 1, maxBatchRegions: 1, relinkAfter: 0, coldMs: 0,
        enteredMs: 1000, store: memoryTranslationStore(), bundleId: 'test', ...boundOf(bound) },
    ()=>clock);
    const [used, left, late] = [0x2000, 0x3000, 0x4000];
    const make = async(/** @type {number} */ at)=>{
        m.write(at, [0xb8, ...le32(at), 0xf4]);
        m.runtime.noteHot(at, 0, 64);
        await until(m, ()=>m.runtime.entryOf(at) >= 0);
    };
    const run = (/** @type {number} */ at)=>m.runtime.run(m.runtime.entryOf(at), 10);
    await make(used);
    await make(left);
    const two = diagnostics(m).heldBytes;
    for (const entries of [[used, left], [used]])
    {
        entries.forEach(run);
        clock += 1000;
        await m.runtime.translatePending();
    }
    run(used);
    await make(late);
    const held = [used, left].map(at=>m.runtime.entryOf(at) >= 0);
    const { evictions } = diagnostics(m);
    await m.runtime.flush();
    return { held, evictions, two };
}

test('what a relink let go unrun comes back with no caller formed later, but when it is come to',
    async t=>{
        if (!probeFeatures().tailCalls)
        {
            t.skip(NO_TAIL_CALLS);
            return;
        }
        const LOOP = 0x2000, F = 0x3000, CALLER = 0x5000;
        for (const worker of [false, true])
        {
            const m = machine({ store: memoryTranslationStore(), leafCalls: false, worker,
                translators: worker ? 1 : 0, relinkAfter: 1, relinkQuiet: 1000,
                relinkUnrun: false });
            try
            {
                m.write(LOOP, [0xb9, ...le32(1000), 0x49, 0x75, 0xfd, 0xf4]);
                // Too long to be formed into a caller.
                m.write(F, [...new Array(3000).fill(0x42), 0xc3]);
                // test eax, eax; jz past the call; call F; hlt
                m.write(CALLER, [0x85, 0xc0, 0x74, 5, ...call(CALLER + 4, F), 0xf4]);
                worker && await untilWorkerLoaded(m);
                const there = (/** @type {number} */ at)=>m.runtime.entryOf(at) >= 0;
                [LOOP, F].forEach(at=>m.runtime.noteHot(at, 0, 64));
                await until(m, ()=>there(LOOP) && there(F));
                m.setReg(4, 0x80000);
                await runToHalt(m, LOOP);
                await until(m, ()=>diagnostics(m).unrunLetGo === 1);
                assert.equal(there(F), false);
                m.runtime.noteHot(CALLER, 0, 64);
                await until(m, ()=>there(CALLER));
                for (let turns = 0; turns < 10; turns++)
                {
                    await m.runtime.translatePending();
                    await turn();
                }
                assert.equal(there(F), false, 'not beside its caller');
                m.runtime.noteHot(F, 0, 64);
                await until(m, ()=>there(F));
                // Come to once, it stays, though the next relink finds it unentered still.
                const { relinks } = diagnostics(m);
                m.setReg(4, 0x80000);
                await runToHalt(m, LOOP);
                await until(m, ()=>diagnostics(m).relinks > relinks);
                assert.ok(there(F));
                assert.equal(diagnostics(m).unrunLetGo, there(CALLER) ? 1 : 2);
            }
            finally
            {
                await m.runtime.flush();
            }
        }
    });

test('a runtime that ended still reports, though its regions\' facts are gone', async()=>{
    const m = machine({ batchRegions: 1, maxBatchRegions: 1, relinkAfter: 0, heldDigests: true,
        store: memoryTranslationStore(), bundleId: 'test' });
    m.write(0x2000, [0xb8, ...le32(1), 0xf4]);
    m.runtime.noteHot(0x2000, 0, 64);
    await until(m, ()=>m.runtime.entryOf(0x2000) >= 0);
    const running = diagnostics(m);
    assert.equal(running.heldDigests.regions.length, 1);
    assert.equal(running.entered.regions.never, 1);
    await m.runtime.flush();
    m.runtime.releaseModules?.();
    const ended = diagnostics(m);
    assert.equal(ended.heldDigests, undefined);
    assert.equal(ended.entered, undefined);
});

/** @type {[string, (bound: number) => Record<string, unknown>][]} */
const BOUNDS = [['cacheBytes', bound=>({ cacheBytes: bound })], ['charge', bound=>{
    let taken = 0;
    return { charge: {
        take: (/** @type {number} */ bytes)=>{
            const fits = bound === 0 || taken + bytes <= bound;
            taken += fits ? bytes : 0;
            return fits;
        },
        overdraw: ()=>assert.fail('one module let go is room enough'),
        give: (/** @type {number} */ bytes)=>{
            taken -= bytes;
        },
    } };
}]];
for (const [name, boundOf] of BOUNDS)
{
    test(`where memory is short the module not entered for the longest goes first, with no age`
        + ` (\`coldMs\` 0) to read the marks for; with no bound none goes (${name})`, async()=>{
        const free = await thirdOverRoomForTwo(boundOf, 0);
        assert.deepEqual([free.held, free.evictions], [[true, true], 0]);
        const short = await thirdOverRoomForTwo(boundOf, free.two);
        assert.deepEqual(short.held, [true, false], 'the one that goes on running is held');
        assert.equal(short.evictions, 1);
    });
}

test('a program run under a host\'s bound (`charge`) a few modules high runs as it does without'
    + ' one, never holds past it, and gives back all it took', async()=>{
    const free = await ceilingRun(61, { cacheBytes: 0 });
    const bound = Math.ceil(5 * free.heldBytes / free.heldModules);
    let taken = 0;
    let most = 0;
    let refused = 0;
    const charge = {
        /** @param {number} bytes */
        take(bytes){
            if (taken + bytes > bound)
            {
                refused++;
                return false;
            }
            taken += bytes;
            most = Math.max(most, taken);
            return true;
        },
        overdraw(){
            assert.fail('a bound of five modules is never overdrawn');
        },
        /** @param {number} bytes */
        give(bytes){
            taken -= bytes;
        },
    };
    const bounded = await ceilingRun(61, { cacheBytes: 0, charge });
    assert.deepEqual(bounded.state, free.state, 'the same registers and memory');
    assert.ok(most <= bound, `took ${most} of ${bound}`);
    assert.ok(refused > 10 && bounded.evictions > 10,
        `${refused} refused, ${bounded.evictions} let go`);
    assert.equal(taken, bounded.heldBytes, 'what is held is what was taken, nothing given twice');
});

test('under a bound no module fits, what runs is taken past it (`overdraw`), counted, given back',
    async()=>{
        const free = await ceilingRun(61, { cacheBytes: 0 });
        let taken = 0;
        let overdrawn = 0;
        const charge = {
            take: ()=>false,
            /** @param {number} bytes */
            overdraw(bytes){
                overdrawn += bytes;
                taken += bytes;
            },
            /** @param {number} bytes */
            give(bytes){
                taken -= bytes;
            },
        };
        const bounded = await ceilingRun(61, { cacheBytes: 0, charge });
        assert.deepEqual(bounded.state, free.state, 'the same registers and memory');
        assert.ok(overdrawn > 0 && bounded.overdrawnBytes === overdrawn,
            `${overdrawn} overdrawn, ${bounded.overdrawnBytes} counted`);
        assert.equal(taken, bounded.heldBytes, 'nothing held that was not taken');
    });

/** @type {[string, { worker?: boolean, translators?: number }][]} */
const RUNTIMES = [['here', {}], ['in a worker', { worker: true, translators: 1 }]];
for (const [where, config] of RUNTIMES)
{
    test(`modules a relink replaced are collected: one generation lives (${where})`, async t=>{
        setFlagsFromString('--expose-gc');
        const gc = /** @type {() => void} */ (runInNewContext('gc'));
        const m = machine({ ...config, batchRegions: 2, maxBatchRegions: 2, relinkAfter: 8,
            relinkQuiet: 0, store: memoryTranslationStore(), bundleId: 'test' });
        // Its worker would keep the test's process alive past a failure.
        t.after(()=>m.runtime.flush());
        if (config.worker)
        {
            await untilWorkerLoaded(m);
        }
        /** @type {number[]} */
        const running = [];
        // Waves of new code: each relinks the regions of the waves before it again.
        for (let wave = 0, next = 0x2000; wave < 6; wave++)
        {
            for (let i = 0; i < 8; i++, next += 0x1000)
            {
                m.write(next, piece(wave * 8 + i, 50, 3).code);
                m.runtime.noteHot(next, 0, 2);
                running.push(next);
            }
            const relinks = diagnostics(m).relinks;
            await until(m, ()=>{
                for (const at of running)
                {
                    const entry = m.runtime.entryOf(at);
                    if (entry >= 0)
                    {
                        m.runtime.run(entry, 1000);
                    }
                }
                return diagnostics(m).relinks > relinks
                    && running.every(at=>m.runtime.entryOf(at) >= 0);
            });
        }
        for (let round = 0; round < 4; round++)
        {
            gc();
            await turn();
        }
        const { relinked, heldModules, heldFunctions, moduleLives: lives } = diagnostics(m);
        assert.ok(relinked >= 30, `${relinked} regions relinked`);
        assert.equal(lives.instances - lives.instancesCollected, heldModules,
            'the instances alive are the ones held');
        const compiled = lives.compiled - lives.compiledCollected;
        assert.ok(compiled <= heldModules, `${compiled} compiled modules alive for ${heldModules}`);
        assert.ok(lives.functions - lives.functionsCollected <= heldFunctions,
            `${lives.functions - lives.functionsCollected} functions alive for ${heldFunctions}`);
        assert.ok(lives.functions > heldFunctions, 'the batches the relink replaced were counted');
    });
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`eviction leaves a shared block with its new owner, ${bits}-bit`, async t=>{
        const m = machine({ translateOnce: false, cacheBytes: 1 }, undefined, bits);
        t.after(()=>m.runtime.flush());
        // Both regions include the target. Only one module fits at a time.
        const target = 0x3000;
        const start = 0x2000;
        m.write(target, [0xb8, ...le32(42), 0xf4]);
        m.write(start, [0xe9, ...le32(target - start - 5)]);
        for (const at of [target, start])
        {
            m.runtime.noteHot(at, 0, 64);
            await m.runtime.translatePending();
            assert.ok(m.runtime.entryOf(at) >= 0);
        }
        assert.equal(diagnostics(m).evictions, 1);
        const slot = m.runtime.entryOf(target);
        assert.ok(slot >= 0);
        assert.equal(m.runtime.run(slot, 100).kind, 'halt');
        assert.equal(m.reg(0), 42);
    });

    test(`a relink releases replaced and evicted batches, ${bits}-bit`, async t=>{
        setFlagsFromString('--expose-gc');
        const gc = /** @type {() => void} */ (runInNewContext('gc'));
        const starts = [0x2000, 0x3000, 0x4000, 0x5000];
        const keys = [];
        let cacheBytes = 0;
        for (const bounded of [false, true])
        {
            /** @type {Set<string>} */
            const stored = new Set();
            const store = { ...memoryTranslationStore(),
                hold: (/** @type {string} */ key)=>stored.add(key),
                retire: (/** @type {string} */ key)=>stored.delete(key) };
            const m = machine({ batchRegions: 1, maxBatchRegions: 1, relinkAfter: 4,
                relinkQuiet: 0, relinkUnrun: true, store, bundleId: 'test', cacheBytes,
                dispatch: true, crossTailCalls: false }, undefined, bits);
            t.after(()=>m.runtime.flush());
            for (const at of starts)
            {
                m.write(at, [0xb8, ...le32(at), 0xf4]);
                m.runtime.noteHot(at, 0, 64);
                await until(m, ()=>m.runtime.entryOf(at) >= 0);
            }
            const before = diagnostics(m);
            assert.equal(before.heldModules, starts.length);
            assert.equal(stored.size, starts.length);
            await m.runtime.translatePending();
            keys.push(diagnostics(m).batchModulesHeld);
            for (let round = 0; round < 4; round++)
            {
                gc();
                await turn();
            }
            const d = diagnostics(m);
            const lives = d.moduleLives;
            assert.equal(d.relinks, 1);
            assert.equal(d.evictedRegions > 0, bounded);
            assert.equal(d.relinked + d.evictedRegions, starts.length);
            assert.equal(d.heldModules, 1);
            assert.equal(lives.instances - lives.instancesCollected, 1);
            assert.equal(lives.compiled - lives.compiledCollected, 1);
            assert.equal(lives.functions - lives.functionsCollected, d.heldFunctions,
                'the functions alive are the held module\'s');
            assert.equal(lives.bytes - lives.bytesCollected, d.heldBytes);
            assert.equal(lives.functions, starts.length + d.heldFunctions,
                'a batch of one function each, then the relink\'s');
            assert.equal(d.sharedHeld.held, 1);
            assert.equal(stored.size, 1);
            const running = starts.filter(at=>m.runtime.entryOf(at) >= 0);
            assert.equal(running.length, d.relinked);
            for (const at of running)
            {
                assert.equal(m.runtime.run(m.runtime.entryOf(at), 100).kind, 'halt');
                assert.equal(m.reg(0), at);
            }
            // Leave room for the original batches alone on the second pass.
            cacheBytes = before.heldBytes;
        }
        assert.deepEqual(keys, [1, 1], 'the old keys left before collection');
    });
}

test('every module let go is told to the host by its bytes (`letGo`), none twice', async()=>{
    const free = await ceilingRun(62, { cacheBytes: 0 });
    const cacheBytes = Math.ceil(5 * free.heldBytes / free.heldModules);
    /** @type {number[]} */
    const told = [];
    let taken = 0;
    const charge = {
        take: (/** @type {number} */ bytes)=>{
            taken += bytes;
            return true;
        },
        overdraw: ()=>assert.fail('never past a bound that takes all'),
        give: ()=>{},
    };
    const run = await ceilingRun(62, { cacheBytes, charge,
        letGo: (/** @type {number} */ bytes)=>told.push(bytes) });
    assert.ok(run.evictions > 10, `${run.evictions} modules let go`);
    assert.ok(told.every(bytes=>bytes > 0));
    assert.equal(taken - told.reduce((sum, bytes)=>sum + bytes, 0), run.heldBytes,
        'every module held is still held or was told let go, once');
});

/**
 * A program that calls a few functions once, as a load does, then runs a loop
 * over another, the loop run again and again for `frames` as a level's frames
 * are, each 120 000 instructions (0.12 ms of the runtime's work) and 10 ms of the
 * clock: under `coldMs` the modules the loop never enters are let go, those it
 * enters stay, and the program leaves what it leaves without.
 *
 * @param {Record<string, unknown>} config @param {number} frames
 * @param {number} [budget]  a slice's: one past the loop's whole run leaves no slice ending in
 *     the callee, so the runtime's loop never enters it, only the loop's tail calls do
 * @param {number} [idleMs]  then the clock moved on so far with nothing run, the
 *     translator's turn given, and one frame more
 * @param {(m: ReturnType<typeof machine>) => void} [halfway]  called between two frames
 * @param {number} [again]  the functions called once more after each so many frames
 */
async function loadThenLoop(config, frames, budget = 200, idleMs = 0, halfway = undefined,
    again = Infinity)
{
    let clock = 0;
    const DRIVER = 0x2000;
    const LOOP = 0x2800;
    const FUNCTIONS = 0x3000;
    const DATA = 0x9000;
    const m = machine({ leafCalls: false, batchRegions: 1, maxBatchRegions: 1, relinkAfter: 0,
        store: memoryTranslationStore(), bundleId: 'test', ...config }, ()=>clock);
    try
    {
        // f_i: add eax, k; add [DATA + 4 i], eax; ret
        const functions = [0, 1, 2, 3, 4].map(i=>{
            const at = FUNCTIONS + i * 0x40;
            m.write(at, [0x05, ...le32(0x01010101 * (i + 1)), 0x01, 0x05, ...le32(DATA + i * 4),
                0xc3]);
            return at;
        });
        const [loopee, ...loaded] = functions;
        /** @type {number[]} */
        const load = [];
        for (const target of loaded)
        {
            load.push(...call(DRIVER + load.length, target));
        }
        load.push(0xf4);
        m.write(DRIVER, load);
        // mov ecx, 20000; L: call loopee; dec ecx; jnz L; hlt
        const code = [0xb9, ...le32(20_000)];
        const head = code.length;
        code.push(...call(LOOP + head, loopee));
        code.push(0x49, 0x0f, 0x85, ...le32(head - (code.length + 7)), 0xf4);
        m.write(LOOP, code);
        for (const at of [...functions, DRIVER, LOOP])
        {
            m.runtime.noteHot(at, 0, 64);
            await until(m, ()=>m.runtime.entryOf(at) >= 0);
        }
        m.setReg(4, 0x80000);
        await runToHalt(m, DRIVER, { turns: true, budget: 200 });
        const frame = async()=>{
            m.setReg(4, 0x80000);
            await runToHalt(m, LOOP, { turns: true, budget });
            clock += 10;
            // The translator's turn a frame's end gives it.
            await m.runtime.translatePending();
        };
        for (let at = 0; at < frames; at++)
        {
            await frame();
            if (at === frames >> 1)
            {
                halfway?.(m);
            }
            if (at % again === again - 1)
            {
                m.setReg(4, 0x80000);
                await runToHalt(m, DRIVER, { turns: true, budget: 200 });
            }
        }
        if (idleMs > 0)
        {
            clock += idleMs;
            await m.runtime.translatePending();
            await frame();
        }
        const d = diagnostics(m);
        return { state: [m.reg(0), m.reg(4), ...m.read(DATA, 20)], d,
            loaded: loaded.filter(at=>m.runtime.entryOf(at) >= 0).length };
    }
    finally
    {
        await m.runtime.flush();
    }
}

test('the modules of code the engine has not entered for `coldMs` are let go, those it'
    + ' enters stay, and the program runs as it does without', async()=>{
    // 60 frames of 0.12 ms of work past an age of 3 ms: what the loop never runs is let
    // go once the runtime has worked 3 ms without entering it, seen at a sweep a quarter
    // of that apart.
    const swept = await loadThenLoop({ coldMs: 3 }, 60);
    const kept = await loadThenLoop({ coldMs: 0 }, 60);
    assert.deepEqual(swept.state, kept.state);
    assert.equal(kept.d.evictedCold, 0);
    assert.equal(kept.d.coldMs, 0, 'no age: none let go for it');
    assert.equal(kept.loaded, 4);
    assert.equal(swept.d.evictedCold, 5, 'the four called once and the code that called them');
    assert.equal(swept.loaded, 0, 'the functions called once no longer have an entry');
    assert.equal(swept.d.heldModules, 2, 'the loop and its callee held');
    assert.ok(swept.d.sharedHeld, 'the store keeps compiled modules for other runtimes');
    assert.ok(swept.d.sharedHeld.held <= 2,
        `kept for other runtimes: ${swept.d.sharedHeld.held}, without the age`
        + ` ${kept.d.sharedHeld.held}`);
    // 10 frames in, nothing has gone a whole age without an entry.
    const early = await loadThenLoop({ coldMs: 3 }, 10);
    assert.equal(early.d.evictedCold, 0);
});

test('code let go for its age that came back is kept longer, twice as long each time', async()=>{
    // Called again after 4.8 ms of work: past the age of 3, and within twice that.
    const kept = await loadThenLoop({ coldMs: 0 }, 400, 200, 0, undefined, 40);
    const swept = await loadThenLoop({ coldMs: 3 }, 400, 200, 0, undefined, 40);
    assert.deepEqual(swept.state, kept.state);
    assert.equal(swept.d.evictedCold, 5, 'each let go the once');
    assert.equal(swept.d.returns.regions, 5);
    assert.equal(swept.loaded, 4);
});

test('every module let go at once comes back from the store, and the program runs as before',
    async()=>{
        /** @type {any} */
        let gone = null;
        const once = await loadThenLoop({ coldMs: 0 }, 20, 200, 0, m=>{
            const held = diagnostics(m).heldModules;
            gone = { held, went: m.runtime.letGoModules?.(), left: diagnostics(m).heldModules };
        });
        const kept = await loadThenLoop({ coldMs: 0 }, 20);
        assert.ok(gone.held > 0);
        assert.deepEqual(gone, { held: gone.held, went: gone.held, left: 0 });
        assert.deepEqual(once.state, kept.state);
        assert.ok(once.d.heldModules > 0, 'the loop is held again');
    });

test('a runtime left idle far past `coldMs` of the clock lets nothing go for it: its code ages'
    + ' by its own work, and the frame after runs on what it held', async()=>{
    const idle = await loadThenLoop({ coldMs: 3 }, 2, 200, 60_000);
    const kept = await loadThenLoop({ coldMs: 0 }, 2, 200, 60_000);
    assert.deepEqual(idle.state, kept.state);
    assert.equal(idle.d.evictedCold, 0, 'nothing let go while the runtime waited');
    assert.equal(idle.d.broughtBack, 0, 'nothing brought back');
    assert.equal(idle.loaded, 4);
});

test('a module entered only by another module\'s tail calls, which the runtime\'s loop never'
    + ' enters, is held while the program runs it, and what is charged is what is held',
async()=>{
    let taken = 0;
    const charge = {
        take: (/** @type {number} */ bytes)=>{
            taken += bytes;
            return true;
        },
        overdraw: ()=>assert.fail('never past a bound that takes all'),
        give: (/** @type {number} */ bytes)=>{
            taken -= bytes;
        },
    };
    const swept = await loadThenLoop({ coldMs: 3, charge }, 60, 1_000_000);
    const kept = await loadThenLoop({ coldMs: 0 }, 60, 1_000_000);
    assert.deepEqual(swept.state, kept.state);
    assert.equal(swept.d.evictions, 5, 'the load\'s code alone let go');
    assert.equal(swept.d.broughtBack, 0, 'nothing let go was asked for again');
    assert.equal(swept.d.heldModules, 2, 'the loop and its callee held');
    assert.equal(taken, swept.d.heldBytes, 'what is charged is what is held');
});

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`a short queue tail needs no module of its own, ${bits}-bit`, async()=>{
        for (const limit of [32, 40, 256])
        {
            const m = machine({ maxBatchRegions: limit }, undefined, bits);
            for (let i = 0; i < 40; i++)
            {
                const at = 0x2000 + i * 64;
                m.write(at, [0xb8, ...le32(i), 0xf4]);
                m.runtime.noteHot(at, 0, 64);
            }
            assert.equal(await m.runtime.translatePending(), Math.min(limit, 40));
            await m.runtime.translatePending();
            assert.equal(diagnostics(m).modules, limit < 40 ? 2 : 1);
            for (let i = 0; i < 40; i++)
            {
                const slot = m.runtime.entryOf(0x2000 + i * 64);
                assert.equal(m.runtime.run(slot, 100).kind, 'halt');
                assert.equal(m.reg(0), i);
            }
        }
    });
}

test('page watches fit two bits per page and keep neighbours independent', async()=>{
    const key = Symbol.for('bottlify.buffers');
    const scope = /** @type {any} */ (globalThis);
    const previous = scope[key];
    let size = 0;
    scope[key] = {
        /** @param {{ purpose: string }} owner @param {ArrayBuffer} buffer */
        note(owner, buffer){
            if (owner.purpose === 'page watch table')
            {
                size = buffer.byteLength;
            }
        },
    };
    try
    {
        const m = machine({});
        assert.equal(size, (1 << 20) / 4);
        for (let page = 4; page < 8; page++)
        {
            m.write(page << 12, [0xf4]);
            m.runtime.noteHot(page << 12, 0, 64);
        }
        assert.equal(await m.runtime.translatePending(), 4);
        for (let page = 4; page < 8; page++)
        {
            m.runtime.noteHot((page << 12) + 32, 0, 64);
        }
        for (const page of [6, 4, 7, 5])
        {
            assert.ok(m.runtime.entryOf(page << 12) >= 0);
            m.runtime.invalidatePage(page);
            assert.equal(m.runtime.entryOf(page << 12), -1);
        }
        assert.equal(diagnostics(m).queueDrops, 4);
    }
    finally
    {
        scope[key] = previous;
    }
});
