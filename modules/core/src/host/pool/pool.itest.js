/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The pool's workers, on threads of their own, lent to a cork runtime over a
 * port: what they publish runs as what the runtime publishes inline (the
 * gate of the lent path), and the emitting was theirs.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callingLoop, machine, observe, random, translateUntil,
    untilTranslatorsLoaded }
    from '../../../../cork/src/testing/seeded-pieces.js';
import { translatorWorkerUrl } from '../../../../cork/src/runtime/runtime.js';
import { openProcessWorker } from '../process-worker.js';
import { createTranslatorPool, portTranslator } from './pool.js';
import { testRun } from '../../layers/cpu/testing.fixture.js';

for (const seed of [21, 22, 23])
{
    test(`what a lent worker publishes runs as what is published inline (seed ${seed})`,
        { timeout: 120000 }, async()=>{
            const url = translatorWorkerUrl();
            assert.ok(url, 'the translation worker\'s file is named');
            const { runs: inline } = await observe(seed, {});
            const pool = createTranslatorPool({ open: ()=>openProcessWorker(url),
                perProcess: 2, run: testRun });
            /** @type {number[]} */
            const recalled = [];
            try
            {
                const { runs: lent, workerMs } = await observe(seed,
                    { worker: true, translators: 0, timings: true }, async m=>{
                        await pool.addProcess(1, {
                            lend: port=>m.runtime.attachTranslator?.(portTranslator(port)),
                            recall: token=>recalled.push(token),
                        });
                        return 1;
                    });
                assert.ok(!inline.includes('untranslated'), 'inline translated every start');
                assert.deepEqual(lent, inline);
                assert.ok(workerMs > 0, 'the lent worker emitted');
                assert.deepEqual(pool.diagnostics().byProcess, { 1: 1 });
            }
            finally
            {
                pool.removeProcess(1);
                await pool.dispose();
            }
        });
}

/** The seeded program on a pool whose workers go idle, sleep and are closed at any moment.
 * @param {number} seed */
const closedAtRandom = async seed=>{
    const url = /** @type {string} */ (translatorWorkerUrl());
    const next = random(seed);
    let clock = 0;
    const pool = createTranslatorPool({ open: ()=>openProcessWorker(url), perProcess: 2,
        run: testRun, now: ()=>clock, windowMs: 1e9, restAfterMs: 1000, closeAfterMs: 1 });
    /** @type {Map<number, any>} */
    const lent = new Map();
    /** @type {ReturnType<typeof setInterval> | undefined} */
    let looks;
    try
    {
        const { runs } = await observe(seed, { worker: true, translators: 0 }, async m=>{
            await pool.addProcess(1, {
                lend: (port, token)=>{
                    lent.set(token, portTranslator(port));
                    m.runtime.attachTranslator?.(lent.get(token));
                },
                recall: token=>{
                    m.runtime.detachTranslator?.(lent.get(token));
                    lent.delete(token);
                },
                demand: ()=>m.runtime.translatedHere?.() ?? 0,
            });
            // The first is there as the program begins.
            await untilTranslatorsLoaded(m, 1);
            looks = setInterval(()=>{
                // Hours to the pool: a batch out is no work of such a window.
                clock += next() < 0.5 ? 1e6 : 0;
                pool.tick();
            }, 1);
            return 1;
        });
        const { closed, opened } = pool.diagnostics();
        return { runs, closed, opened };
    }
    finally
    {
        clearInterval(looks);
        pool.removeProcess(1);
        await pool.dispose();
    }
};

test('workers taken back and closed at any moment change nothing published',
    { timeout: 120000 }, async()=>{
        let gone = 0;
        let again = 0;
        for (let seed = 31; seed < 55; seed++)
        {
            const { runs: inline } = await observe(seed, {});
            const { runs, closed, opened } = await closedAtRandom(seed);
            assert.ok(!inline.includes('untranslated'), 'inline translated every start');
            assert.deepEqual(runs, inline, `seed ${seed}`);
            gone += closed;
            again += opened - 1;
        }
        assert.ok(gone >= 4 && again >= 2, `${gone} closed, ${again} opened again`);
    });

test('work that waits for a translator has the pool lend one it took back as idle',
    { timeout: 120000 }, async()=>{
        const url = translatorWorkerUrl();
        assert.ok(url, 'the translation worker\'s file is named');
        // The pool's clock is the test's, its looks too.
        let clock = 0;
        const pool = createTranslatorPool({ open: ()=>openProcessWorker(url), perProcess: 1,
            run: testRun, now: ()=>clock, windowMs: 1e9 });
        const m = machine({ worker: true, translators: 0, callTargets: true, callReturn: false,
            predictAfter: 1, relinkAfter: 0 }, { shared: true });
        /** @type {Map<number, any>} */
        const lent = new Map();
        const at = 0x2000;
        const reforms = ()=>/** @type {any} */ (m.runtime.diagnostics()).reforms;
        const look = async()=>{
            clock += 1000;
            pool.tick();
            await new Promise(resolve=>setTimeout(resolve, 5));
        };
        try
        {
            await pool.addProcess(1, {
                lend: (port, token)=>{
                    lent.set(token, portTranslator(port));
                    m.runtime.attachTranslator?.(lent.get(token));
                },
                recall: token=>{
                    m.runtime.detachTranslator?.(lent.get(token));
                    lent.delete(token);
                },
                demand: ()=>m.runtime.translatedHere?.() ?? 0,
            });
            const { code, table, slots, f, g } = callingLoop(at);
            m.write(at, code);
            m.write(table, slots);
            for (const hot of [f, g, at])
            {
                m.runtime.noteHot(hot, 0, 64);
            }
            await translateUntil(m, ()=>m.runtime.entryOf(at) >= 0);
            for (let i = 0; i < 100 && lent.size > 0; i++)
            {
                await look();
            }
            assert.equal(lent.size, 0, 'taken back in quiet play');
            // The call is due from here on; nothing new runs, so nothing is emitted here.
            const before = reforms();
            for (let i = 0; i < 400 && reforms() === before; i++)
            {
                m.setReg(4, 0x80000);
                m.runtime.run(m.runtime.entryOf(at), 1_000_000);
                await m.runtime.translatePending();
                await look();
            }
            assert.ok(reforms() > before, 'formed again, by the one lent for it');
        }
        finally
        {
            pool.removeProcess(1);
            await m.runtime.flush();
            await pool.dispose();
        }
    });
