/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Two executors of one process, one in a worker, relinking the functions both run from the
 * modules of the process's store, which each translation thread reads in the run's cache where
 * the store keeps them. The programs leave what they leave run alone, with no store at all.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCorkHost } from './cork-host.js';
import { createBell, createRemoteExecutor } from './executor.js';
import { STORE_SPACE } from './store-relay.js';
import { createCacheTranslationStore } from './translation-store.js';
import { testCache } from '../../cache/testing.fixture.js';
import { opfsDisk } from '../../filesystem/internal/opfs-disk.js';
import { fakeOpfs } from '../../filesystem/internal/opfs.fixture.js';
import * as engine from '../../../../../cork/src/index.js';
import { testAccount, testAccountCalls, testRun } from '../testing.fixture.js';

/** A record of the store an executor asked for not written or read: no test expects one. */
const failOnStore = (/** @type {string} */ detail)=>assert.fail(detail);

const ENGINE_URL = new URL('../../../../../cork/src/index.js', import.meta.url).href;
const MEMORY = 4 << 20;
const FUNCTIONS = 0x50000;
const DRIVERS = [0x40000, 0x48000];
const DATA = [0x30000, 0x31000];
const STACKS = [0x300000, 0x2f0000];
const TRAP_PORT = 0xb077;
/** What an executor retires with no new region before it relinks: its functions are all made in
 * less, and it goes on far longer. */
const QUIET = 400_000;
/** One region a module: a relink puts running regions into one module. */
const CORK = { hotThreshold: 4, wasmInterpreter: true, sliceMs: Infinity, leafBytes: 1,
    batchRegions: 1, maxBatchRegions: 1, relinkAfter: 2, relinkQuiet: QUIET, bundleId: 'test' };
const CONFIG = {
    memoryBudget: testAccount(), memorySize: MEMORY, trapPort: TRAP_PORT, entryVector: 0x7000,
    initialStack: STACKS[0], closedBelow: 0x10000, executors: 2, run: testRun };

/** @param {number} value */
const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];
/** @param {number} at @param {number} target */
const call = (at, target)=>[0xe8, ...u32(target - (at + 5))];
const settle = ()=>new Promise(resolve=>setTimeout(resolve, 0));

/**
 * Functions both drivers call, each driver a loop over all of them.
 * f_i: add eax, k; xor ebx, eax; add [ebp + 4 i], eax; ret
 */
function programs(){
    const count = 12;
    const functions = Array.from({ length: count }, (_, i)=>({ at: FUNCTIONS + i * 0x40,
        code: [0x05, ...u32(i * 7919 + 3), 0x31, 0xc3, 0x01, 0x45, i * 4, 0xc3] }));
    const drivers = DRIVERS.map((at, which)=>{
        const code = [0xb9, ...u32(60_000 + which * 1000)];
        for (const one of which === 0 ? functions : [...functions].reverse())
        {
            code.push(...call(at + code.length, one.at));
        }
        code.push(0x49, 0x0f, 0x85, ...u32(5 - (code.length + 7)), 0xf4);
        return { at, code, eax: 1 + which, ebx: 2 + which };
    });
    return { count, functions, drivers };
}

/** One program alone on one executor, no store of functions: what it leaves.
 * @param {ReturnType<typeof programs>} made @param {number} which */
async function alone(made, which){
    const host = createCorkHost({ ...CONFIG, executors: 1, engine, cork: CORK });
    host.onTrap(()=>{});
    for (const { at, code } of [...made.functions, made.drivers[which]])
    {
        host.writePhysical(at, new Uint8Array(code));
    }
    const { at, eax, ebx } = made.drivers[which];
    host.writeReg32('eax', eax);
    host.writeReg32('ebx', ebx);
    host.writeReg32('ebp', DATA[which]);
    host.writeReg32('esp', STACKS[which]);
    host.writeReg32('eip', at);
    for (let turn = 0; turn < 100_000 && !host.halted(); turn++)
    {
        host.runSlice(1000);
        await host.cork().translatePending();
    }
    assert.ok(host.halted());
    return [host.readReg32('eax') >>> 0, host.readReg32('ebx') >>> 0,
        ...host.readPhysical(DATA[which], made.count * 4)];
}

test('two executors relink the same functions from the store\'s modules, gone to the disk, each'
    + ' program leaving what it leaves alone', async()=>{
    const made = programs();
    const expected = [await alone(made, 0), await alone(made, 1)];
    // Its records go to the disk once, before any relink, which has to ask them back. No clock
    // moves after that: a jump of it between the asking and the reading would send one there
    // again, which no run's does, and that region is emitted (`stored-functions.test.js`).
    const cache = await testCache({ coldAfterMs: 1000, disk: opfsDisk(fakeOpfs().root) });
    const store = createCacheTranslationStore({ reader: cache.reader, persistent: false,
        join: cache.join, persist: ()=>{}, under: prefix=>cache.keeper.under(prefix) }, 'two',
    engine.recordFrames);
    const process = createCorkHost({ ...CONFIG, engine, cork: { ...CORK, store } });
    process.onTrap(()=>{});
    // The worker's configuration is data: the store stays here, as the cpu layer leaves it.
    const remote = await createRemoteExecutor({ store, storeFailed: failOnStore, run: testRun,
        account: testAccountCalls,
        host: process, index: 1, engineUrl: ENGINE_URL,
        config: { ...CONFIG, cork: CORK }, bell: createBell(testRun),
        cache: { join: cache.join, space: cache.space(STORE_SPACE) } });
    try
    {
        for (const { at, code } of [...made.functions, ...made.drivers])
        {
            process.writePhysical(at, new Uint8Array(code));
        }
        /** @param {number} which */
        const begin = which=>{
            const { at, eax, ebx } = made.drivers[which];
            process.writeReg32('eax', eax);
            process.writeReg32('ebx', ebx);
            process.writeReg32('ebp', DATA[which]);
            process.writeReg32('esp', STACKS[which]);
            process.writeReg32('eip', at);
        };
        remote.onBlock(()=>begin(1));
        remote.start(1000);
        begin(0);
        let own = false;
        let other = false;
        const started = Date.now();
        const records = ()=>/** @type {{ bodies: number, hotBytes: number }} */ (
            cache.keeper.under('records/two/'));
        // A region and its module each: the functions and the two drivers.
        const all = 2 * (made.count + 2);
        let cold = false;
        /** Whether every record went to the disk, both executors standing between two slices:
         * not one still being written, which goes on in the next. */
        const toDisk = async()=>{
            for (let k = 0; k < 20 && records().hotBytes > 0; k++)
            {
                cache.idle(5000);
                await settle();
            }
            return records().hotBytes === 0;
        };
        while (!(own && other) && Date.now() - started < 600_000)
        {
            if (!own)
            {
                process.runSlice(1000);
                process.cork().translatePending().catch(()=>{});
                own = process.halted();
            }
            if (!other)
            {
                const ended = remote.step();
                if (ended !== null)
                {
                    assert.equal(ended.fault, null);
                    other = ended.halted;
                    if (!cold && records().bodies >= all)
                    {
                        cold = await toDisk();
                        assert.equal(process.cork().diagnostics().relinked, 0, 'before any relink');
                    }
                    if (!other)
                    {
                        remote.start(1000);
                    }
                }
            }
            await settle();
        }
        assert.ok(own && other, 'both ran to the end');
        assert.ok(cold, 'the records went to the disk');
        assert.ok(records().hotBytes > 0, 'and came back');
        const view = new DataView(remote.block().buffer, remote.block().byteOffset);
        const layout = process.blockLayout();
        const states = [
            [process.readReg32('eax') >>> 0, process.readReg32('ebx') >>> 0,
                ...process.readPhysical(DATA[0], made.count * 4)],
            [view.getUint32(layout.regs, true), view.getUint32(layout.regs + 3 * 4, true),
                ...process.readPhysical(DATA[1], made.count * 4)],
        ];
        assert.deepEqual(states, expected, 'the same registers and memory as alone');
        /** @type {any[]} */
        const figures = [process.cork().diagnostics(), await remote.diagnostics()];
        assert.ok(figures[0].relinked > 0 && figures[1].relinked > 0, 'both relinked');
        assert.ok(figures.some(one=>one.relinkWaits.chunks > 0), 'a relink waited for the disk');
        // What the other relinked is moved to, not relinked again.
        const how = figures.map(one=>one.relinkHow);
        assert.deepEqual([...new Set(how.flatMap(Object.keys))], ['taken'], JSON.stringify(how));
        assert.ok(how.reduce((sum, one)=>sum + (one.taken ?? 0), 0) >= made.count,
            'every function taken');
    }
    finally
    {
        await remote.close();
    }
});
