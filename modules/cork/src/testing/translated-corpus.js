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
import { createTestMachine } from './machine.js';
import { ENTERED_NOW, flatLayout, mmuAt, usedAt, usedSlot } from '../runtime/layout.js';
import { CORPUS_LAYOUT, judgeAll, loadX86Corpus, outcomeOf, placeCase } from './x86-corpus.js';

const ONLY = new RegExp(process.env.CORPUS_ONLY ?? '', 'i');

/** Where a placed machine's process's range lies: past its RAM, and what lies between. */
const RANGE_AT = 4 << 20;
/** Where its RAM's frames lie in one run: past the range. */
const RUN_AT = 32 << 20;

/**
 * One part of the corpus: the cases whose index is `part` modulo `of`.
 *
 * @param {number} part @param {number} of
 * @param {{ executor?: number, shared?: boolean, growing?: boolean, atomic?: boolean,
 *     placed?: boolean, flat?: boolean }} [where]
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
        placed = flat } = {})
{
    test(`translated code leaves what the processor left, on every case it translates in full`
        + ` (part ${part + 1} of ${of}${executor > 0 ? `, executor ${executor}` : ''}`
        + `${shared ? ', the shared layout' : ''}${growing ? ', a growing memory' : ''}`
        + `${atomic ? ', atomic' : ''}${placed ? ', the range of its process elsewhere' : ''}`
        + `${flat ? ', flat over a run' : ''})`,
    ()=>{
        const cases = loadX86Corpus()
            .filter((one, index)=>index % of === part && ONLY.test(one.name));
        const started = Date.now();
        const result = judgeAll(cases, 'translated', one=>{
            // Judged against the hardware, so exact where the fast default is not.
            const m = createTestMachine({ ramSize: growing ? 64 << 20 : 2 << 20, precise: true,
                executor, shared, atomic, processors: shared ? Math.max(2, executor + 1) : 1,
                ...placed ? { rangeAt: RANGE_AT } : {}, ...flat ? { runAt: RUN_AT } : {},
                ...growing ? { hashSlots: 1 << 12, growing: { tablesAt: 2 << 20, floor: 8 << 20 } }
                    : {} });
            const view = new DataView(m.memory.buffer);
            if (placed)
            {
                // Where code made for the range at 0 reaches it unmoved - the state, the
                // page flags below the case's code, the first frames' entries - all ones:
                // a field wrong, a page closed, a frame elsewhere.
                const bytes = new Uint8Array(m.memory.buffer);
                bytes.fill(0xff, 0, CORPUS_LAYOUT.CODE_AT);
                const frames = mmuAt(m.layout) - RANGE_AT;
                bytes.fill(0xff, frames, frames + 4096);
            }
            // The state where the machine keeps it, the case's bytes in its run.
            const judged = flatLayout(m.layout);
            placeCase(view, judged, one);
            const exit = m.runProgram(CORPUS_LAYOUT.CODE_AT, { budget: 100_000 });
            // The region entered marks itself where the process's range is.
            assert.ok(!placed || exit.kind === -2 || exit.kind === -1
                || view.getUint8(usedAt(m.layout) + usedSlot(CORPUS_LAYOUT.CODE_AT))
                    === ENTERED_NOW,
            `${one.name}: entered, marked where the range lies`);
            if (exit.kind === -2 || exit.kind === -1)
            {
                if (exit.unsupported.size > 0)
                {
                    return { leftOut: exit.unsupported };
                }
                // Nothing left out: the decoder refused the instruction itself.
                return { unsupported: 'a refused encoding', eip: exit.eip,
                    outcome: outcomeOf(view, judged, { fault: null, halted: false }) };
            }
            return { outcome: outcomeOf(view, judged, {
                fault: exit.kind === 4 ? { vector: exit.vector, eip: exit.eip } : null,
                halted: exit.kind === 3,
            }) };
        });
        const seconds = ((Date.now() - started) / 1000).toFixed(1);
        console.log(`translated: ${result.summary}, ${seconds} s`);
        assert.deepEqual(result.stale, [], 'listed as known failures, and passing');
        assert.equal(result.failures.length, 0,
            `${result.failures.length} diverged:\n${result.failures.slice(0, 40).join('\n')}`);
        assert.ok(result.judged > 0);
    });
}
