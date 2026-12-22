/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { hashOfPlan } from '../region.js';
import { random } from '../testing/sequences.js';
import { summaryOfLists } from '../testing/summary-lists.js';
import { Tables } from './layout.js';
import { PAGE_WORDS } from './paged-words.js';
import { NO_FACTS, createRegionFacts } from './region-facts.js';
import { createWordRuns, roomOf } from './word-runs.js';

/** @typedef {{ pages: Set<number>, reads?: Set<number>, formable?: Set<number>,
 *     labels: [number, number][], closed: number[],
 *     plan: import('../region.js').HashPlan }} Facts */
/** @typedef {ReturnType<typeof createRegionFacts>} RegionFacts */

const GRANULE = 1 << Tables.CODE_GRANULE_SHIFT;

/** The granules of each page some span covers: the plain reading of what a write there meets.
 * @param {[number, number][]} code */
function covered(code){
    const said = new Set();
    for (const [start, end] of code.filter(([from, to])=>to > from))
    {
        for (let at = start - start % GRANULE; at < end; at += GRANULE)
        {
            said.add(`${Math.floor(at / 4096)}:${at % 4096 / GRANULE}`);
        }
    }
    return [...said].sort();
}

/** @param {RegionFacts} facts @param {Facts} of */
const putOf = (facts, of)=>facts.put(summaryOfLists(of), of.labels, of.closed);

/** What the runtime asks of a region's facts, of the words. @param {RegionFacts} facts
 * @param {number} at @param {number[]} probes @param {(address: number) => number} read */
function asked(facts, at, probes, read){
    /** @type {string[]} */
    const granules = [];
    facts.granules(at, (page, from, to)=>{
        for (let granule = from; granule < to; granule++)
        {
            granules.push(`${page}:${granule}`);
        }
    });
    return { pages: facts.pages(at).sort(), reads: facts.reads(at).sort(),
        formable: facts.formable(at), closed: facts.closed(at), spans: facts.spans(at),
        blocks: facts.blocks(at), holds: probes.map(address=>facts.holds(at, address)),
        granules: [...new Set(granules)].sort(), hash: facts.hash(at, read) };
}

/** The same, of the lists they were made of. @param {Facts} of @param {number[]} probes
 * @param {(address: number) => number} read */
function plain({ pages, reads = pages, formable = pages, closed, plan }, probes, read){
    return { pages: [...pages].sort(), reads: [...reads].sort(), formable: [...formable],
        closed, spans: plan.spans, blocks: plan.spans.length,
        holds: probes.map(address=>plan.spans.some(([start, end])=>
            address >= start && address < end)),
        granules: covered([...plan.spans, ...plan.helpers.map(([address, length])=>
            /** @type {[number, number]} */ ([address, address + length]))]),
        hash: hashOfPlan(read, plan) };
}

/** A region's lists: mostly small, some of thousands of blocks, some up to the end of 4 GiB.
 * @param {() => number} next @returns {Facts} */
function made(next){
    const pick = (/** @type {number} */ n)=>Math.floor(next() * n);
    const blocks = pick(60) === 0 ? 4000 + pick(4000) : 1 + pick(12);
    /** @type {[number, number][]} */
    const spans = [];
    const last = pick(8) === 0;
    let at = last ? 2 ** 32 - blocks * 40 : pick(0xf0000000);
    for (let i = 0; i < blocks; i++)
    {
        const end = at + (pick(9) === 0 ? 0 : 1 + pick(30));
        spans.push([at, end]);
        at = end + pick(10);
    }
    if (pick(3) === 0)
    {
        spans[blocks - 1][1] = Math.min(2 ** 32, spans[blocks - 1][0] + 9000);
    }
    if (last)
    {
        spans[blocks - 1][1] = 2 ** 32;
    }
    const some = (/** @type {number} */ most, /** @type {() => any} */ one)=>
        Array.from({ length: pick(most) }, one);
    const page = ()=>pick(1 << 20);
    const own = new Set([spans[0][0] >>> 12, ...some(4, page)]);
    return { pages: own, plan: { spans, named: some(4, ()=>pick(2 ** 32)),
        // A slot of a 64-bit image can lie anywhere, below its base too.
        tables: some(3, ()=>[pick(2 ** 40) - 2 ** 36, 4 * pick(20)]),
        // Each once, by address, as forming names them.
        helpers: some(3, ()=>[pick(0xf0000000), pick(6000)]).sort((a, b)=>a[0] - b[0]) },
    labels: spans.map(([start], i)=>[start, i]), closed: some(4, ()=>pick(2 ** 32)),
    ...pick(4) === 0 ? {} : { reads: new Set([...own, ...some(6, page)]),
        formable: new Set([...some(6, page), ...own]) } };
}

for (const where of ['spare pages', 'arrays of its own'])
{
    test(`facts in ${where} answer as the lists they were made of, over seeded regions put and`
        + ' dropped', async t=>{
        const run = await createMemory({ memory: { hot: 64 << 20 } });
        t.after(()=>run.close());
        const free = run.pages.free();
        for (const seed of [1, 2])
        {
            const next = random(seed);
            const pick = (/** @type {number} */ n)=>Math.floor(next() * n);
            const facts = createRegionFacts(where === 'spare pages' ? run : undefined);
            const read = (/** @type {number} */ address)=>Math.imul(
                address ^ Math.floor(address / 2 ** 32) * 0x85ebca6b, 0x9e3779b1) >>> 24;
            /** @type {{ facts: number, of: Facts }[]} */
            const live = [];
            for (let step = 0; step < 250; step++)
            {
                if (live.length > 40 || (live.length > 0 && pick(3) === 0))
                {
                    const [gone] = live.splice(pick(live.length), 1);
                    facts.drop(gone);
                    assert.equal(gone.facts, NO_FACTS);
                    assert.throws(()=>facts.pages(gone.facts), /taken out/);
                }
                const of = made(next);
                live.push({ facts: putOf(facts, of), of });
                // One just made and one that others were put and dropped around.
                for (const one of [live[live.length - 1], live[pick(live.length)]])
                {
                    const { spans } = one.of.plan;
                    const probes = Array.from({ length: 12 }, ()=>{
                        const [start, end] = spans[pick(spans.length)];
                        return [start - 1, start, end - 1, end][pick(4)];
                    });
                    assert.deepEqual(asked(facts, one.facts, probes, read),
                        plain(one.of, probes, read));
                    const { labels } = one.of;
                    assert.ok(facts.labelled(one.facts, labels.map(([a, b])=>[a, b])));
                    const other = labels.map(([a, b])=>/** @type {[number, number]} */ ([a, b]));
                    other[pick(other.length)][pick(2)]++;
                    assert.ok(!facts.labelled(one.facts, other));
                    assert.ok(!facts.labelled(one.facts, labels.slice(1)));
                }
            }
            // All dropped and put again, in another order, they need no more room.
            const held = facts.bytes();
            for (let round = 0; round < 300; round++)
            {
                live.forEach(facts.drop);
                live.reverse().forEach(one=>{
                    one.facts = putOf(facts, one.of);
                });
            }
            const { shared, own } = facts.bytes();
            assert.ok(shared + own <= held.shared + held.own + PAGE_WORDS * 4,
                `${shared + own} bytes, ${held.shared + held.own} before`);
            assert.ok(where === 'spare pages' ? shared > 0 : shared === 0 && own > 0);
            assert.equal(run.pages.free(), free - shared / (PAGE_WORDS * 4));
            facts.release();
            assert.equal(run.pages.free(), free, 'given back at the end');
            assert.throws(()=>facts.spans(live[0].facts), /taken out/);
        }
    });
}

test('runs never overlap, each fits its room, and room given back is taken again', ()=>{
    const next = random(9);
    const pick = (/** @type {number} */ n)=>Math.floor(next() * n);
    const runs = createWordRuns(null);
    /** @type {{ at: number, length: number, mark: number }[]} */
    const live = [];
    const wordsOf = (/** @type {{ at: number, length: number }} */ { at, length })=>
        runs.pages[at >>> 14].subarray(at & PAGE_WORDS - 1, (at & PAGE_WORDS - 1) + length);
    /** The most bytes held after the first half and after the second. @type {number[]} */
    const held = [];
    for (let step = 1; step <= 20_000; step++)
    {
        if (live.length > 300)
        {
            const [gone] = live.splice(pick(live.length), 1);
            assert.ok(wordsOf(gone).every(word=>word === gone.mark), 'nobody wrote in it');
            runs.give(gone.at, gone.length);
        }
        const length = pick(400) === 0 ? PAGE_WORDS - 2 + pick(9) : 1 + pick(300);
        const one = { at: runs.take(length), length, mark: step };
        assert.equal(wordsOf(one).length, length, 'whole in its page');
        wordsOf(one).fill(step);
        live.push(one);
        if (step % 10_000 === 0)
        {
            held.push(runs.bytes().own);
        }
    }
    assert.ok(held[1] < held[0] * 1.5, `${held} bytes with as many live`);
    for (let length = 1; length <= PAGE_WORDS; length++)
    {
        const room = roomOf(length);
        assert.ok(room >= length && room <= PAGE_WORDS && room < length * 1.125 + 4);
        assert.equal(roomOf(room), room);
    }
});
