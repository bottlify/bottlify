/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The regions let go for being quiet: a module that holds a load's code beside a loop's is
 * built anew without the load's, on a translator, and the program leaves what it leaves
 * with nothing let go.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { machine, random, translateUntil, untilTranslatorsLoaded }
    from '../testing/seeded-pieces.js';
import { memoryTranslationStore } from './cache.js';
import { ownLayout } from './layout.js';
import { openTranslationWorker } from './translator.js';
import { translatorWorkerUrl } from './translators.js';

const COUNT = 40;
const WINDOW = 1000;
const STACK = 0x80000;
const { eip: EIP } = ownLayout({ ramSize: 4 << 20, hashSlots: 1 << 16 });
/** Where function `i` lies: a page each, so letting one go touches no other's. */
const at = (/** @type {number} */ i)=>0x2000 + i * 0x1000;
/** @param {number} v */
const le = v=>[v & 0xff, v >>> 8 & 0xff, v >>> 16 & 0xff, v >>> 24 & 0xff];

/**
 * A runtime with one translator over `COUNT` functions translated into one batch, each: add
 * eax, k; xor ebx, eax; call the next `calls` says; ret.
 *
 * @param {Record<string, unknown>} config @param {(i: number) => number} [calls]  -1 for none
 */
async function programs(config, calls = ()=>-1){
    let clock = 0;
    const m = machine({ worker: true, translators: 1, batchRegions: COUNT, maxBatchRegions: COUNT,
        relinkAfter: 0, leafCalls: false, leastGiven: 1, enteredMs: WINDOW,
        store: memoryTranslationStore(), bundleId: 'test', ...config }, { now: ()=>clock });
    /** A pool's translator, lent as the host's pool lends it (`translators` 0). @type {any} */
    let lent = null;
    const lend = async()=>{
        lent = await openTranslationWorker(String(translatorWorkerUrl()));
        m.runtime.attachTranslator?.(lent);
        await untilTranslatorsLoaded(m, 1);
    };
    if (config.translators === 0)
    {
        await lend();
    }
    else if (config.worker !== false)
    {
        await untilTranslatorsLoaded(m, 1);
    }
    for (let i = 0; i < COUNT; i++)
    {
        const code = [0x05, ...le(i * 0x01010101 + 7), 0x31, 0xc3];
        const next = calls(i);
        if (next >= 0)
        {
            code.push(0xe8, ...le(at(next) - (at(i) + code.length + 5)));
        }
        m.write(at(i), [...code, 0xc3]);
        // A caller for each: call it; hlt
        m.write(at(i) + 0x800, [0xe8, ...le(at(i) - (at(i) + 0x805)), 0xf4]);
        m.runtime.noteHot(at(i), 0, 64);
        m.runtime.noteHot(at(i) + 0x800, 0, 64);
    }
    const has = (/** @type {number} */ i)=>m.runtime.entryOf(at(i)) >= 0;
    const all = Array.from({ length: COUNT }, (_, i)=>i);
    await translateUntil(m, ()=>all.every(i=>has(i) && m.runtime.entryOf(at(i) + 0x800) >= 0));
    const told = ()=>/** @type {any} */ (m.runtime.diagnostics());
    return {
        m, has, told, lend,
        takeBack: ()=>m.runtime.detachTranslator?.(lent),
        /** Runs functions to their halts, what is not translated asked for first. */
        async run(/** @type {number[]} */ which){
            for (const i of which)
            {
                m.setReg(4, STACK);
                let eip = at(i) + 0x800;
                for (;;)
                {
                    const from = eip;
                    if (m.runtime.entryOf(from) < 0)
                    {
                        m.runtime.noteHot(from, 0, 64);
                        await translateUntil(m, ()=>m.runtime.entryOf(from) >= 0);
                    }
                    const exit = m.runtime.run(m.runtime.entryOf(from), 1000);
                    if (exit.kind === 'halt')
                    {
                        break;
                    }
                    assert.equal(exit.kind, 'untranslated');
                    eip = new DataView(m.memory.buffer).getUint32(EIP, true);
                }
            }
        },
        /** The window over, the runtime given its turn, and what that sent out taken in. */
        async window(ms = WINDOW){
            clock += ms;
            await m.runtime.translatePending();
            assert.ok(told().batchesOut <= 1, 'one relink out at a time');
            await translateUntil(m, ()=>told().batchesOut === 0);
            await m.runtime.translatePending();
        },
        state: ()=>[m.reg(0), m.reg(3), m.reg(4)],
    };
}

test('a module more than half quiet is built anew without what no window entered', async()=>{
    const p = await programs({ quietWindows: 3 });
    try
    {
        const before = p.told().heldBytes;
        const running = [3, 17, 30];
        await p.run(Array.from({ length: COUNT }, (_, i)=>i));
        for (let k = 0; k < 4; k++)
        {
            await p.window();
            await p.run(running);
            assert.equal(p.told().coldRegions, 0, `${k + 1} windows in, nothing is quiet enough`);
        }
        await p.window();
        const { coldRegions, coldRelinks, heldBytes, heldModules, coldGivenBytes } = p.told();
        assert.equal(coldRelinks, 1);
        assert.ok(coldRegions >= COUNT - running.length, `${coldRegions} let go`);
        assert.ok(heldBytes < before / 4, `${heldBytes} of ${before} bytes held`);
        assert.ok(Math.abs(before - heldBytes - coldGivenBytes) < before / 5,
            `${coldGivenBytes} said to be given back of ${before - heldBytes}`);
        assert.equal(heldModules, 1);
        assert.deepEqual(Array.from({ length: COUNT }, (_, i)=>i).filter(p.has), running);
        const kept = p.told().regions;
        await p.run(running);
        for (let k = 0; k < 8; k++)
        {
            await p.window();
            await p.run(running);
        }
        assert.equal(p.told().coldRelinks, 1, 'what runs is not built again');
        assert.equal(p.told().regions, kept);
    }
    finally
    {
        await p.m.runtime.flush();
    }
});

test('what a relink could not move stays, and is not asked for again and again', async()=>{
    // Every record gone from the store and its code changed unseen: the relink forms another
    // region than the one that runs, which is not moved.
    const p = await programs({ quietWindows: 1, store: null });
    try
    {
        await p.run([3, 7]);
        p.m.write(at(3) + 1, le(0x7f7f7f7f));
        for (let k = 0; k < 12; k++)
        {
            await p.window();
            await p.run([3, 7]);
        }
        assert.ok(p.has(3) && p.has(7), 'both run on');
        assert.ok(p.told().coldRegions >= COUNT - 2, 'the quiet ones went');
        assert.equal(p.told().coldRelinks, 1);
    }
    finally
    {
        await p.m.runtime.flush();
    }
});

test('time an executor slept lets nothing go', async()=>{
    const p = await programs({ quietWindows: 3 });
    try
    {
        await p.run([1]);
        for (let k = 0; k < 40; k++)
        {
            await p.window(WINDOW * 100);
        }
        assert.equal(p.told().coldRegions, 0);
        assert.ok(p.has(20));
    }
    finally
    {
        await p.m.runtime.flush();
    }
});

test('a region asked for again after it was let go stays twice as long', async()=>{
    const p = await programs({ quietWindows: 1 });
    try
    {
        /** How many windows function 5 stays, once it ran. */
        const stays = async()=>{
            await p.run([5, 9]);
            for (let windows = 1; ; windows++)
            {
                assert.ok(windows < 40, 'it goes');
                await p.window();
                await p.run([9]);
                if (!p.has(5))
                {
                    return windows;
                }
            }
        };
        const first = await stays(), second = await stays(), third = await stays();
        assert.ok(second > first && third > second, [first, second, third].join());
    }
    finally
    {
        await p.m.runtime.flush();
    }
});

test('a level\'s worth of quiet regions goes a few at a call, and not one call looks at them all',
    async()=>{
        const count = 1500;
        let clock = 0;
        const m = machine({ batchRegions: 256, maxBatchRegions: 256, relinkAfter: 0,
            enteredMs: WINDOW, quietWindows: 1, holdMs: 0, store: memoryTranslationStore(),
            bundleId: 'test' }, { now: ()=>clock });
        const told = ()=>/** @type {any} */ (m.runtime.diagnostics());
        const place = (/** @type {number} */ i)=>0x2000 + i * 0x40;
        for (let i = 0; i < count; i++)
        {
            m.write(place(i), [0xb8, ...le(i), 0xf4]);
            m.runtime.noteHot(place(i), 0, 64);
        }
        await translateUntil(m, ()=>m.runtime.entryOf(place(count - 1)) >= 0
            && told().regions === count);
        /** @type {number[]} */
        const left = [];
        for (let k = 0; k < 96; k++)
        {
            clock += k % 16 === 0 ? WINDOW : 0;
            m.runtime.run(m.runtime.entryOf(place(0)), 10);
            const before = told().regions;
            await m.runtime.translatePending();
            left.push(before - told().regions);
        }
        assert.ok(told().regions < 300, `${told().regions} stay beside the one that runs`);
        assert.ok(Math.max(...left) <= 128, `at the most ${Math.max(...left)} at a call`);
        assert.ok(left.filter(Boolean).length >= 3, left.join());
        await m.runtime.flush();
    });

test('without a translator to build the rest only what is quiet whole is let go', async()=>{
    // A batch of 8: the functions of one run, those of the others do not.
    const p = await programs({ quietWindows: 1, worker: false, batchRegions: 8,
        maxBatchRegions: 8 });
    try
    {
        const modules = p.told().heldModules;
        await p.run([1]);
        for (let k = 0; k < 6; k++)
        {
            await p.window();
            await p.run([1]);
        }
        const { coldRelinks, coldRegions, heldModules, regions } = p.told();
        assert.equal(coldRelinks, 0);
        assert.ok(modules > 4 && heldModules <= 2, `${heldModules} of ${modules} modules`);
        assert.ok(coldRegions > COUNT && regions > 2, 'what lies beside the one that runs stays');
    }
    finally
    {
        await p.m.runtime.flush();
    }
});

test('a pool that took its last translator back is asked for one where the quiet are worth it',
    async()=>{
        for (const [worthTranslator, asks] of /** @type {const} */ ([[1, true], [1 << 30, false]]))
        {
            const p = await programs({ quietWindows: 1, translators: 0, worthTranslator });
            try
            {
                const demand = ()=>Number(p.m.runtime.translatedHere?.());
                await p.run([1]);
                await p.window();
                p.takeBack();
                const before = demand();
                for (let k = 0; k < 4; k++)
                {
                    await p.window();
                    await p.run([1]);
                }
                assert.equal(demand() > before, asks, `${before} -> ${demand()}`);
                assert.equal(p.told().coldRelinks, 0, 'and nothing goes until it is here');
                await p.lend();
                for (let k = 0; k < 2; k++)
                {
                    await p.window();
                    await p.run([1]);
                }
                assert.equal(p.told().coldRelinks, 1);
            }
            finally
            {
                await p.m.runtime.flush();
            }
        }
    });

// The gate: a seeded program that goes from one set of functions to another, some calling
// others, with regions let go as soon as a window passed them by, against none let go.
for (const seed of [1, 2, 3, 4])
{
    test(`a program leaves the same with its quiet regions let go all the while (seed ${seed})`,
        async()=>{
            /** @param {number} quietWindows */
            const played = async quietWindows=>{
                const next = random(seed);
                const pick = (/** @type {number} */ n)=>Math.floor(next() * n);
                const calls = Array.from({ length: COUNT }, (_, i)=>(pick(2) === 0 && i < COUNT - 1
                    ? i + 1 + pick(COUNT - 1 - i) : -1));
                const p = await programs({ quietWindows }, i=>calls[i]);
                const states = [];
                try
                {
                    for (let phase = 0; phase < 6; phase++)
                    {
                        const set = Array.from({ length: 4 }, ()=>pick(COUNT));
                        for (let k = 0; k < 4; k++)
                        {
                            await p.run(set);
                            states.push(p.state());
                            await p.window();
                        }
                    }
                    return { states, told: p.told() };
                }
                finally
                {
                    await p.m.runtime.flush();
                }
            };
            const kept = await played(0), gone = await played(1);
            assert.deepEqual(gone.states, kept.states);
            assert.equal(kept.told.coldRegions, 0);
            assert.ok(gone.told.coldRelinks >= 2 && gone.told.broughtBack > 0,
                `${gone.told.coldRelinks} relinks, ${gone.told.broughtBack} brought back`);
        });
}
