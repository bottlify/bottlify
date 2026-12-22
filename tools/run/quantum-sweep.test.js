/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { countIn, sweep } from './quantum-sweep.mjs';

test('a pattern counts its lines, or adds up what its group caught', ()=>{
    const text = 'lost a.iwd\nwrong 3\nlost b.iwd\nwrong 4\n';
    assert.equal(countIn(text, '^lost'), 2);
    assert.equal(countIn(text, '^wrong (\\d+)'), 7);
    assert.equal(countIn(text, '^none'), 0);
    assert.equal(countIn(text, '^frames (\\d+)'), 'not printed');
});

test('each outcome is told by its first quantum, and one that does not repeat is said', async()=>{
    let runs = 0;
    const steady = async(/** @type {number} */ quantum)=>({ code: 0, instructions: 100,
        text: `ran ${++runs}\nwrong ${quantum > 2 ? 1 : 0}\n` });
    const { rows, outcomes } = await sweep([1, 2, 3, 4], ['^wrong (\\d+)'], 2, steady);
    assert.deepEqual(rows.map(({ quantum })=>quantum), [1, 2, 3, 4]);
    assert.deepEqual(outcomes, [
        { outcome: 'exit 0, ^wrong (\\d+): 0', quantum: 1, of: 2, repeats: true },
        { outcome: 'exit 0, ^wrong (\\d+): 1', quantum: 3, of: 2, repeats: true }]);
    assert.equal(runs, 6);

    const drifting = async()=>({ code: 0, text: 'wrong 0\n', instructions: ++runs });
    const { outcomes: [one] } = await sweep([1, 2], ['^wrong (\\d+)'], 1, drifting);
    assert.equal(one.repeats, false, 'the same count by other instructions is not the same run');
});
