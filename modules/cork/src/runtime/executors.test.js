/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The executors' gate: an executor past the first runs its process's threads
 * over the same guest RAM with a state block, tables and wasm interpreter
 * statics of its own (`executorLayout`), all at addresses its translations
 * carry as constants. Seeded sequences translated on the third executor of a
 * memory leave what the instruction model leaves, as on the first -- every
 * x87, MMX and SSE form of the sequences' pool, and the locked forms in the
 * atomic variant. The corpus on such an executor is
 * `emit/corpus-executor.itest.js`, two interpreter tiers sharing a memory
 * `interp-wasm.test.js`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createJudge } from '../testing/sequences-judge.js';
import { LOCKED_POOL } from '../testing/locked-sequences.js';
import { bodyOf, namesOf, preambleOf, random } from '../testing/sequences.js';
import {
    LOW_STATE, PAGE, Tables, blockFields, codeRangesAt, executorBytes, executorLayout, mmuAt,
    ownLayout, pageFlagsAt, sharedLayout, statePageOf, tablesSize, usedAt,
} from './layout.js';

const COUNT = Number(process.env.EXECUTOR_SEQUENCES ?? 2000);
const THIRD = { executors: 3, executor: 2 };

/**
 * Judges `count` sequences on a judge whose translator is the third executor.
 *
 * @param {ReturnType<typeof createJudge>} judge @param {number} count
 * @param {(next: () => number) => { body: number[], setup: number[] }} draw
 * @param {import('../testing/sequences.js').Form[] | undefined} pool
 */
async function judgeAll(judge, count, draw, pool){
    const next = random(0xe8ec5);
    /** @type {string[]} */
    const failures = [];
    let judged = 0;
    for (let index = 0; index < count; index++)
    {
        const { body, setup } = draw(next);
        const result = await judge.judge(body, setup);
        if (result === null)
        {
            continue;
        }
        judged++;
        if (result.divergences.length > 0 && failures.length < 20)
        {
            failures.push(`#${index} ${namesOf(body, pool)}: ${result.divergences.slice(0, 4)
                .map(one=>`${one.name} ${String(one.expected)} != ${String(one.actual)}`)
                .join('; ')}`);
        }
    }
    assert.ok(judged > count * 0.9, `${judged} of ${count} ran`);
    assert.ok(judge.published() > judged * 0.9,
        `the translator published an entry for ${judge.published()} of ${judged}`);
    assert.deepEqual(failures, []);
}

test('an executor\'s layout moves its state and tables, and only those', ()=>{
    const own = ownLayout({ ramSize: 1 << 20, hashSlots: 1 << 16 });
    const base = Math.ceil((own.tables + tablesSize(own)) / PAGE) * PAGE + executorBytes(own);
    const moved = executorLayout(own, base);
    assert.equal(moved.regs, base + own.regs);
    assert.equal(moved.eflags, base + own.eflags);
    assert.equal(moved.nanFirst, base + /** @type {number} */ (own.nanFirst));
    assert.equal(moved.tables + Tables.OWN, base + PAGE, 'its own tables past its state page');
    assert.equal(moved.ramBase, own.ramBase, 'guest RAM is the process\'s');
    assert.equal(moved.gsBase, -1, 'an absent field stays absent');
    assert.notEqual(moved.id, own.id, 'its translations are its own');
    assert.throws(()=>executorLayout(own, own.tables), /is in the first's/);
    // In a run's memory its pages may lie before the first's, but none in them, nor so low that
    // the offset its tables are told by would be below zero.
    const placed = ownLayout({ ramSize: 1 << 20, hashSlots: 1 << 16, ramBase: 0,
        stateAt: 64 << 20 });
    const before = (64 << 20) - executorBytes(placed);
    assert.equal(executorLayout(placed, before).tables + Tables.OWN, before + PAGE);
    assert.throws(()=>executorLayout(placed, before + PAGE), /is in the first's/);
    assert.throws(()=>executorLayout(placed, 0), /or no page/);
});

test('an executor past the first has room for its own tables and none for the process\'s', ()=>{
    const own = ownLayout({ ramSize: 1 << 20, hashSlots: 1 << 16, processors: 2 });
    const base = Math.ceil((own.tables + tablesSize(own)) / PAGE) * PAGE;
    const moved = executorLayout(own, base);
    const hash = (1 << 16) * Tables.HASH_SLOT;
    const undo = 16 + Tables.UNDO_ENTRIES * Tables.UNDO_ENTRY;
    assert.equal(executorBytes(own), PAGE + Math.ceil((undo + hash) / PAGE) * PAGE);
    for (const [name, at] of Object.entries({ flags: pageFlagsAt(moved), used: usedAt(moved),
        granules: codeRangesAt(moved), frames: mmuAt(moved) }))
    {
        assert.ok(at >= own.tables && at < own.tables + Tables.OWN, `${name}: the first's`);
    }
    for (const at of [Tables.STALE_LOW, Tables.STALE_END, Tables.UNDO_HEAD, Tables.UNDO_RING,
        Tables.TRANSFERS, Tables.HASH])
    {
        assert.ok(moved.tables + at >= base + PAGE
            && moved.tables + at < base + executorBytes(own), `${at}: its own`);
    }
});

test('RAM from the memory\'s start puts the state page at LOW_STATE, each field where it lies'
    + ' in a page as with RAM a page in', ()=>{
    const paged = ownLayout({ ramSize: 1 << 20, hashSlots: 1 << 16, processors: 2 });
    const low = ownLayout({ ramSize: 1 << 20, hashSlots: 1 << 16, processors: 2, ramBase: 0 });
    assert.deepEqual([low.ramBase, low.regs, low.tables], [0, LOW_STATE, 1 << 20]);
    assert.equal(low.interrupt, LOW_STATE + /** @type {number} */ (paged.interrupt));
    assert.equal(low.nanFirst, LOW_STATE + /** @type {number} */ (paged.nanFirst));
    assert.notEqual(low.id, paged.id, 'its translations are its own');
    // The process's lock word is no state field: one address for every executor.
    assert.deepEqual(blockFields(low), { ...blockFields(paged), ramBase: 0, tables: 1 << 20,
        lockWord: low.lockWord, id: low.id }, 'a state block reads the same either way');
    assert.equal(low.lockWord, LOW_STATE + /** @type {number} */ (paged.lockWord));
    assert.equal(blockFields(low).eflags, paged.eflags);
    const base = Math.ceil((low.tables + tablesSize(low)) / PAGE) * PAGE;
    const moved = executorLayout(low, base, 1);
    assert.deepEqual([moved.regs, moved.eflags, moved.tables + Tables.OWN],
        [base, base + paged.eflags, base + PAGE]);
    assert.equal(moved.lockWord, low.lockWord, 'the first executor\'s, where it is');
    const shared = sharedLayout(low);
    assert.equal(shared.lockWord, low.lockWord);
    assert.deepEqual([shared.regs, shared.eflags, shared.interrupt],
        [0, paged.eflags, sharedLayout(paged).interrupt], 'from the instance\'s state base');
    assert.equal(statePageOf(low), LOW_STATE);
    assert.throws(()=>ownLayout({ ramSize: 1 << 20, ramBase: LOW_STATE }), /not at 0 or one page/);
});

test('a layout of several executors names the processor each is, and one names none', ()=>{
    const single = ownLayout({ ramSize: 1 << 20, hashSlots: 1 << 16 });
    assert.equal(ownLayout({ ramSize: 1 << 20, hashSlots: 1 << 16, processors: 1 }).id, single.id,
        'one processor\'s layout -- and so its stored translations -- is what it was');
    assert.equal(single.processors, undefined);
    const own = ownLayout({ ramSize: 1 << 20, hashSlots: 1 << 16, processors: 4 });
    assert.deepEqual([own.processors, own.processor], [4, 0]);
    assert.notEqual(own.id, single.id, 'cpuid answers differently in its code');
    const base = Math.ceil((own.tables + tablesSize(own)) / PAGE) * PAGE + executorBytes(own);
    const third = executorLayout(own, base + executorBytes(own), 3);
    assert.deepEqual([third.processors, third.processor], [4, 3]);
    assert.throws(()=>executorLayout(own, base, 4), /executor 4 of 4/);
    assert.equal(executorLayout(single, base, 7).processor, undefined,
        'a layout of one processor names none past it');
});

test('sequences translated on the third executor of a memory leave what the model leaves',
    async()=>{
        await judgeAll(createJudge({ executor: THIRD }), COUNT,
            next=>({ body: bodyOf(next), setup: preambleOf(next) }), undefined);
    });

test('locked sequences, atomic, on the third executor leave what the model leaves', async()=>{
    await judgeAll(createJudge({ pool: LOCKED_POOL, cork: { atomic: true }, executor: THIRD }),
        COUNT / 4, next=>({ body: bodyOf(next, { pool: LOCKED_POOL }), setup: [] }), LOCKED_POOL);
});
