/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hexOf } from '../hash.js';
import { random } from '../testing/seeded-pieces.js';
import { BLOCKS } from './region-words.js';
import { HEADER, wordsIn } from './summary-words.js';
import { FirstReader, beginJobs, endJobs, putJob, readJobs, writeFirsts } from './first-rows.js';

/** @typedef {import('./first-batch.js').FirstJob} FirstJob */
/** @typedef {import('./first-batch.js').First} First */

test('jobs and what came of them are read back as they were written, over seeded batches', ()=>{
    const next = random(0xf1);
    const pick = (/** @type {number} */ n)=>Math.floor(next() * n);
    // Below 4 GiB as a rule, and past it, as a 64-bit image's; the low word's top bit set too.
    const address = ()=>[pick(2 ** 32), 0xffffffff, pick(2 ** 44), 0][pick(4)];
    /** @template T @param {() => T} one @param {number} [most] */
    const some = (one, most = 4)=>Array.from({ length: pick(most) }, one);
    /** @template T @param {() => T} one */
    const maybe = one=>(pick(2) === 0 ? undefined : one());
    const pair = ()=>/** @type {[number, number]} */ ([address(), address()]);
    const site = ()=>/** @type {[number, number[]]} */ ([address(), some(address)]);
    // With blocks and no other part, in an array longer than it is.
    const drawSummary = ()=>{
        const blocks = pick(24);
        const words = Uint32Array.from({ length: HEADER + 2 * blocks + pick(9) },
            ()=>pick(2 ** 32));
        words.fill(0, 0, HEADER);
        words[BLOCKS] = blocks;
        return words;
    };
    for (let round = 0; round < 300; round++)
    {
        /** @type {FirstJob[]} */
        const jobs = some(()=>{
            /** @type {FirstJob} */
            const job = { entry: address(), entryTop: pick(9), checked: pick(2) === 0,
                precision: /** @type {const} */ ([undefined, 'wide', 'narrow', 'mixed'])[pick(4)],
                floats: maybe(()=>true), frameFallback: maybe(()=>pick(256)),
                ownWindows: maybe(()=>true) };
            if (pick(3) === 0)
            {
                job.copies = pick(2) === 0;
                job.again = { targets: maybe(()=>some(site)), added: some(site),
                    worth: pick(2) === 0, stops: maybe(()=>some(address)),
                    bases: maybe(()=>some(pair)) };
                return job;
            }
            const seam = maybe(address);
            if (seam !== undefined)
            {
                job.seam = seam;
            }
            if (pick(2) === 0)
            {
                job.registers = Array.from({ length: 16 },
                    ()=>(pick(3) === 0 ? null : pick(2 ** 32)));
            }
            return job;
        }, 40);
        beginJobs();
        for (const job of jobs)
        {
            putJob(job.entry, job.entryTop, job.checked, job, job, job.seam);
        }
        const words = structuredClone(endJobs());
        const read = structuredClone(readJobs(words, jobs.length));
        assert.deepEqual(read, jobs.map(job=>({ copies: undefined, again: undefined,
            seam: undefined, registers: undefined, ...job })), `round ${round}`);

        /** @type {First[]} */
        const firsts = some(()=>{
            const missed = some(()=>/** @type {[number, number[], string]} */ (
                [address(), some(address), ['full', 'cold'][pick(2)]]));
            const none = /** @type {const} */ (['covered', 'nothing', 'unformed'])[pick(8)];
            const at = { entry: address(), entryTop: pick(9), missed };
            return none !== undefined ? { ...at, none } : { ...at,
                high: pick(2 ** 32) | 0, low: pick(9),
                x87: pick(2) === 0, stops: maybe(()=>some(address)), bases: maybe(()=>some(pair)),
                refused: some(()=>/** @type {[string, number]} */ ([`op ${pick(3)}`, pick(9)])),
                summary: drawSummary() };
        }, 40);
        const rows = structuredClone(writeFirsts(firsts));
        const reader = new FirstReader();
        reader.begin(rows);
        assert.equal(rows.count, firsts.length);
        for (const first of firsts)
        {
            reader.next();
            const { entry, entryTop, none, missed } = reader;
            assert.deepEqual({ entry, entryTop, missed }, { entry: first.entry,
                entryTop: first.entryTop, missed: first.missed });
            assert.equal(none, 'none' in first ? first.none : '');
            if ('none' in first)
            {
                continue;
            }
            const { hash, x87, stops, bases, summary } = reader;
            assert.deepEqual([hash, x87, stops, bases, summary],
                [hexOf(first.high, first.low), first.x87, first.stops, first.bases,
                    first.summary.slice(0, wordsIn(first.summary))]);
            /** @type {Record<string, number>} */
            const counted = { 'op 1': 5 };
            /** @type {Record<string, number>} */
            const by = { 'op 1': 5 };
            reader.addRefused(counted);
            first.refused.forEach(([opcode, times])=>{ by[opcode] = (by[opcode] ?? 0) + times; });
            assert.deepEqual(counted, by);
        }
        // A summary is the region's own: the rows gone, it stands.
        const { summary } = reader;
        const was = [...summary];
        rows.words.fill(7);
        assert.deepEqual([...summary], was);
    }
});
