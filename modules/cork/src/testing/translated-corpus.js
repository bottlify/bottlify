/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The hardware corpus on translated code: every case placed in a test
 * machine's state block, its code translated region by region and run, and
 * judged against what the processor left (`x86-corpus.js` says how). A case
 * that reaches an instruction the emitter leaves to the interpreter is counted
 * by that instruction's opcode and not judged here -- the interpreter's suite
 * judges it -- and the list is printed with the count.
 *
 * Run in parts, `emit/corpus-N.itest.js`, each every `of`-th case from its own
 * offset, so a part stays short.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { translatedTier } from './corpus-tiers.js';
import { judgeAll, loadX86Corpus } from './x86-corpus.js';

const ONLY = new RegExp(process.env.CORPUS_ONLY ?? '', 'i');

/**
 * One part of the corpus: the cases whose index is `part` modulo `of`.
 *
 * @param {number} part @param {number} of
 * @param {{ executor?: number, shared?: boolean, growing?: boolean, atomic?: boolean,
 *     placed?: boolean, flat?: boolean, corpus?: 'x86-corpus' | 'x86-floats' }} [where]
 *     the executor of a shared memory the machine is: its state and tables past the
 *     first's, as for every executor of a process but the first; shared: the code
 *     translated for the process's shared layout, run with this executor's bases; growing:
 *     a memory that grows (`ownLayout`'s `ramFloor`), its tables inside the RAM past the
 *     cases' pages, holding the RAM up to them; atomic: the regions in the atomic variant,
 *     as every executor of a process with more than one runs them; placed: the process's
 *     state and tables in a range of their own past the RAM, the code made for it at 0 and
 *     given the range's place as it is instantiated (`placedLayout`); flat: placed, and the
 *     RAM's frames in one run that the code addresses with no table read (`flatLayout`)
 */
export function testTranslatedCorpus(part, of,
    { executor = 0, shared = false, growing = false, atomic = false, flat = false,
        placed = flat, corpus = 'x86-corpus' } = {})
{
    test(`translated code leaves what the processor left, on every case it translates in full`
        + ` (part ${part + 1} of ${of}${executor > 0 ? `, executor ${executor}` : ''}`
        + `${shared ? ', the shared layout' : ''}${growing ? ', a growing memory' : ''}`
        + `${atomic ? ', atomic' : ''}${placed ? ', the range of its process elsewhere' : ''}`
        + `${flat ? ', flat over a run' : ''}${corpus === 'x86-floats' ? ', the floats' : ''})`,
    ()=>{
        const cases = loadX86Corpus(corpus, index=>index % of === part)
            .filter(one=>ONLY.test(one.name));
        const started = Date.now();
        const result = judgeAll(cases, 'translated',
            translatedTier({ executor, shared, growing, atomic, placed, flat }),
            corpus === 'x86-corpus' ? undefined : []);
        const seconds = ((Date.now() - started) / 1000).toFixed(1);
        console.log(`translated: ${result.summary}, ${seconds} s`);
        assert.deepEqual(result.stale, [], 'listed as known failures, and passing');
        assert.equal(result.failures.length, 0,
            `${result.failures.length} diverged:\n${result.failures.slice(0, 40).join('\n')}`);
        assert.ok(result.judged > 0);
    });
}
