/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A region that gives way to a larger one holding it whole (`heldWhole` in publish.js), beside
 * the same programs with both kept: what they leave, and that the smaller has gone.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formRegion } from '../region.js';
import { branchingProgram, wordsOf } from '../testing/branching-program.js';
import { machine } from '../testing/seeded-pieces.js';

const CODE = 0x2000;
const HALT = 0x1000;
const STACK = 0x80000;
const ESP = 4;
/** Instructions a run may take: past them it is one that does not end. */
const MOST = 3000;

/**
 * A program translated first at its blocks from the last to the first, so that later regions
 * hold earlier ones whole, then run from each block to its end where it has one.
 * @param {number} seed @param {boolean} absorb
 */
async function outcome(seed, absorb){
    const m = machine({ absorb, relinkAfter: 0, mergeAfter: 0 });
    const next = wordsOf(seed);
    const { code, read } = branchingProgram(CODE, next, 10 + next() % 30);
    m.write(CODE, [...code]);
    m.write(HALT, [0xf4]);
    const { entries } = formRegion(read, CODE);
    for (const start of [...entries].sort((a, b)=>b - a))
    {
        m.runtime.noteHot(start, 0, 64);
        await m.runtime.translatePending();
    }
    const left = [];
    for (const start of entries)
    {
        for (let register = 0; register < 8; register++)
        {
            m.setReg(register, next() % 50);
        }
        m.setReg(ESP, STACK);
        // Every return past the program's own calls goes to the halt.
        m.write(STACK, Array.from({ length: 256 }, (_, i)=>(i % 4 === 1 ? HALT >> 8 : 0)));
        let entry = m.runtime.entryOf(start);
        let retired = entry < 0 ? MOST : 0;
        while (entry >= 0 && retired < MOST)
        {
            retired += m.runtime.run(entry, MOST).retired;
            entry = m.runtime.entryOf(m.eip());
        }
        left.push(retired < MOST ? [start, m.eip(), retired,
            ...Array.from({ length: 8 }, (_, register)=>m.reg(register))] : null);
    }
    const { absorbed, regions } = /** @type {any} */ (m.runtime.diagnostics());
    await m.runtime.flush();
    return { left, absorbed, regions };
}

test('programs leave the same with a region held whole by a larger one gone', async()=>{
    let absorbed = 0;
    let ended = 0;
    for (let seed = 1; seed <= 150; seed++)
    {
        const [both, one] = [await outcome(seed, false), await outcome(seed, true)];
        one.left.forEach((left, at)=>{
            if (left !== null && both.left[at] !== null)
            {
                assert.deepEqual(left, both.left[at], `seed ${seed}`);
                ended++;
            }
        });
        assert.equal(both.absorbed, 0);
        absorbed += one.absorbed;
    }
    assert.ok(absorbed > 50, `${absorbed} regions gave way`);
    assert.ok(ended > 500, `${ended} runs ended`);
});
