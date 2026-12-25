/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The hardware corpus on code flat over a run whose data and stack lie elsewhere than flat
 * code would look (`shutTo`): every access has to find that out and leave the instruction to
 * the interpreter, which reads the frame table. Where the frame would lie is filled with a
 * pattern, so a read that did not ask answers wrong and a store that did not is seen there.
 * Code that asks (`FrameFallback.ASKS`) finds the frame, and goes on.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Fault, Unsupported, blockState, interpret } from '../interp.js';
import { flatLayout } from '../runtime/layout.js';
import { createTestMachine } from './machine.js';
import { CORPUS_LAYOUT, judgeAll, loadX86Corpus, outcomeOf, placeCase } from './x86-corpus.js';

const RANGE_AT = 4 << 20;
const RUN_AT = 32 << 20;
const POISON = 0xa5;
/** `runProgram`'s answers after which the interpreter takes one instruction: nothing translated
 * to run there, and a fault, which may be the frame's being elsewhere. */
const STUCK = -2, FAULT = 4, HALT = 3;

/** @param {number} part @param {number} of @param {boolean} asks */
export function testAwayCorpus(part, of, asks){
    test(`flat code ${asks ? 'finds a frame elsewhere where it asks'
        : 'leaves each access to a frame elsewhere'} (part ${part + 1} of ${of})`, ()=>{
        const cases = loadX86Corpus().filter((one, index)=>index % of === part);
        let left = 0;
        const result = judgeAll(cases, 'translated', one=>{
            const m = createTestMachine({ ramSize: 2 << 20, precise: true, rangeAt: RANGE_AT,
                runAt: RUN_AT, asks });
            const view = new DataView(m.memory.buffer);
            const flat = flatLayout(m.layout);
            placeCase(view, flat, one);
            const { at, home } = m.putAside(CORPUS_LAYOUT.DATA_AT, POISON);
            // The state where the machine keeps it, the case's bytes where they lie now.
            const judged = { ...flat, ramBase: at - CORPUS_LAYOUT.DATA_AT };
            const state = blockState({ memory: m.memory, layout: m.layout });
            /** @type {{ vector: number, eip: number } | null} */
            let fault = null;
            let halted = false;
            let budget = 100_000;
            /** @type {number} */
            let eip = CORPUS_LAYOUT.CODE_AT;
            const outcome = ()=>outcomeOf(view, judged, { fault, halted });
            while (budget > 0 && !halted && fault === null)
            {
                const exit = m.runProgram(eip, { budget });
                budget -= exit.retired;
                halted = exit.kind === HALT;
                if (exit.kind === FAULT && exit.vector !== 13)
                {
                    fault = { vector: exit.vector, eip: exit.eip };
                }
                else if (exit.kind === FAULT || exit.kind === STUCK)
                {
                    state.syncIn();
                    state.eip = exit.eip;
                    state.halted = false;
                    left++;
                    try
                    {
                        budget -= Math.max(1, interpret(state, 1));
                    }
                    catch (e){
                        if (e instanceof Unsupported)
                        {
                            state.syncOut();
                            return { unsupported: e.op, eip: e.eip ?? -1, outcome: outcome() };
                        }
                        if (!(e instanceof Fault))
                        {
                            throw e;
                        }
                        fault = { vector: e.vector, eip: e.eip ?? exit.eip };
                    }
                    state.syncOut();
                    ({ halted } = state);
                    ({ eip } = state);
                }
                else
                {
                    break;
                }
            }
            assert.ok(home.every(byte=>byte === POISON), `${one.name}: a store where the frame`
                + ' does not lie');
            return { outcome: outcome() };
        });
        console.log(`away: ${result.summary}; ${left} instructions left to the interpreter`);
        // Strings and the like leave where it asks too.
        assert.ok(asks ? left < cases.length / 2 : left > cases.length / 4,
            asks ? 'the frame was found' : 'the frame was asked for');
        assert.equal(result.failures.length, 0,
            `${result.failures.length} diverged:\n${result.failures.slice(0, 40).join('\n')}`);
    });
}
