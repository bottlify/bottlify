/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program grown to near the end of its bottle beside what the run's cache holds in place: each
 * of its pages goes to its own home while the bottle has room elsewhere. One that did not had all
 * the program's flat code dropped, and nothing but its speed told of it. What its executors were
 * lent of the bottle while it was small (`lent-room.js`) is back by then.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../cork/src/index.js';
import { createCorkHost, loadHostEngine } from './layers/cpu/internal/cork-host.js';
import { testAccount } from './layers/cpu/testing.fixture.js';
import { ownedSpace } from './layers/cache/module.js';
import { fakeOpfs } from './layers/filesystem/internal/opfs.fixture.js';
import { openRunCache } from './process/run-cache.js';
import { CODE, FRAME, configOf } from './waits-outside.fixture.js';

const MIB = 2 ** 20;
const RAM = 256 * MIB;
const STEP = 16 * FRAME;
/** The program grows while this many pages are free: with none, one of its own goes to the disk. */
const LEFT = 2 * STEP / FRAME;
/** And so far at the least: the rest is what the cache holds and the engine's tables. */
const GROWN_LEAST = 192 * MIB;
/** The bodies held at each step, and at once at the most: some 21 MiB, as a level's buffers. */
const EACH_STEP = 60;
const HELD_MOST = 2000;
// L: add eax, [ebx]; dec ecx; jnz L; hlt
const READS = [0x03, 0x03, 0xff, 0xc9, 0x75, 0xfa, 0xf4];
const TURNS = 1000;
/** Past what the interpreter always keeps read, and under what it keeps where it is lent room. */
const LONG_AT = 2 * FRAME, LONG = 24_000;
// add eax, 1 over and over; dec ecx; jnz to the first; hlt
const LONG_LOOP = [...new Array(LONG).fill([0x83, 0xc0, 0x01]).flat(), 0xff, 0xc9, 0x0f, 0x85,
    ...new Uint8Array(Int32Array.of(-LONG * 3 - 8).buffer), 0xf4];

/** The page every Windows process reads without a call (KUSER_SHARED_DATA): past the bottle's RAM,
 * so it has no home of its own. */
const SHARED_PAGE = 0x7ffe0000;

/** The lengths of a game's vertex buffers, most under 2 KB, the same in every run. */
function lengths(){
    let state = 1;
    const next = ()=>(state = Math.imul(state, 1103515245) + 12345 & 0x7fffffff) / 2 ** 31;
    return ()=>(next() < 0.7 ? 60 + Math.floor(next() * 1988) : 2048 + Math.floor(next() * 63488));
}

for (const [bits, executors] of /** @type {const} */ (
    [[32, 1], [64, 1], [32, 2], [64, 2]]))
{
    test(`${bits} bits, ${executors} executor(s): a program grown beside held bodies to near the`
        + ' end of its bottle has every page at its home and keeps its flat code', async t=>{
        const run = await createMemory({ memory: { hot: RAM, window: 2 ** 31 }, threads: 8 });
        const home = await openRunCache({ memory: run.arena, pages: run.pages,
            store: fakeOpfs().root, sweepMs: Infinity });
        const config = { ...configOf(bits), cork: { ...configOf(bits).cork, sliceMs: Infinity,
            hotDecay: 2 ** 17 }, memorySize: RAM, executors };
        await loadHostEngine({ ...config, engine, run });
        const opened = { ...config, engine, memoryBudget: testAccount(), run,
            pageFile: home.pageFile };
        const first = createCorkHost(opened);
        /** Every executor of the program, all on this thread: they take turns at its pages. */
        const hosts = [first, ...executors === 1 ? [] : [createCorkHost({ ...opened, executor: 1,
            ...first.makeRoomFor(1) })]];
        t.after(()=>{
            hosts.reverse().forEach(host=>host.dispose?.());
            home.close();
            run.close();
        });
        /** The program reads its word at `address` on `host`.
         * @param {typeof first} host @param {number} address */
        const reads = (host, address)=>{
            host.writeU32Data(address, 1);
            host.writeReg32('eax', 0);
            host.writeReg32('ebx', address);
            host.writeReg32('ecx', TURNS);
            host.writeReg32('eip', CODE);
            while (host.readReg32('ecx') !== 0)
            {
                host.runSlice(100_000);
                assert.equal(host.fault(), null);
            }
            assert.equal(host.readReg32('eax'), TURNS, `what lies at ${address}`);
        };
        assert.ok(first.back(0, STEP));
        first.writePhysical(CODE, Uint8Array.from(READS));
        // Once interpreted: the runtime has seen the run is whole, and makes its code for that.
        for (const host of hosts)
        {
            reads(host, 8 * FRAME);
            host.cork().noteHot(CODE, 0);
            await host.cork().translatePending();
            assert.ok(host.cork().entryOf(CODE, 0) >= 0, 'its loop is translated');
        }

        first.writePhysical(LONG_AT, Uint8Array.from(LONG_LOOP));
        for (const host of hosts)
        {
            host.writeReg32('ecx', 20);
            host.writeReg32('eip', LONG_AT);
            while (host.readReg32('ecx') !== 0)
            {
                host.runSlice(50_000);
            }
            assert.equal(host.corkDiagnostics().lentRecords.lent, 1);
        }

        const { space } = ownedSpace(home.reader, home.own('stores'));
        const length = lengths();
        /** @type {{ release: () => void }[]} */
        const held = [];
        let made = 0;
        let end = STEP;
        while (run.pages.free() >= LEFT)
        {
            end += STEP;
            for (let k = 0; k < EACH_STEP; k++)
            {
                const one = space.hold(`${made++}`, length());
                assert.ok(one !== null, `body ${made} refused, the program at ${end / MIB} MiB`);
                held.push(one);
            }
            for (const one of held.splice(0, Math.max(0, held.length - HELD_MOST)))
            {
                one.release();
            }
            for (let at = end - STEP, turn = 0; at < end; at += FRAME, turn++)
            {
                assert.ok(hosts[turn % executors].back(at, at + FRAME),
                    `no page at ${at / MIB} MiB`);
            }
            // The last page and the one before it: with two, each reads what the other mapped.
            hosts.forEach((host, index)=>reads(host, end - (index + 1) * FRAME));
        }
        assert.ok(end >= GROWN_LEAST, `it grew to ${end / MIB} MiB`);
        assert.deepEqual(hosts.map(host=>host.corkDiagnostics().lentRecords)
            .reduce((sum, one)=>[sum[0] + one.lent, sum[1] + one.back], [0, 0]),
        [executors, executors], 'lent once and given back');
        for (const host of hosts)
        {
            const { runHomes, runLeft, readSwitchesBy, formChanges } = host.corkDiagnostics();
            assert.deepEqual({ away: runHomes.strays, wentHome: runHomes.wentHome, runLeft,
                holed: readSwitchesBy.holed.switched, formChanges },
            { away: 0, wentHome: 0, runLeft: null, holed: 0, formChanges: 0 });
        }
    });
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`${bits} bits: the system's shared page stands in no home of the program's`, async t=>{
        const run = await createMemory({ memory: { hot: RAM, window: 2 ** 31 }, threads: 8 });
        const config = { ...configOf(bits), cork: { ...configOf(bits).cork, sliceMs: Infinity },
            memorySize: RAM };
        await loadHostEngine({ ...config, engine, run });
        const host = createCorkHost({ ...config, engine, memoryBudget: testAccount(), run });
        t.after(()=>{
            host.dispose?.();
            run.close();
        });
        assert.ok(host.back(0, STEP));
        assert.ok(host.back(SHARED_PAGE, SHARED_PAGE + FRAME));
        assert.ok(host.back(STEP, GROWN_LEAST + STEP));
        const { runHomes } = host.corkDiagnostics();
        assert.deepEqual([runHomes.strays, runHomes.largest], [0, []]);
    });
}
