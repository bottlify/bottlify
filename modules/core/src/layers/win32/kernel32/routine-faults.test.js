/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRoutineFaults } from './routine-faults.js';

/** A routine at 0x1000 with a stretch for each moment, whose registers are a list. */
function setup(){
    let thread = { name: 'one' };
    const faults = createRoutineFaults({
        routineOf: pc=>(pc >= 0x1000 && pc < 0x1100 ? { from: 0x1000, to: 0x1100, faults: [
            { from: 0, to: 8, at: 0x20, args: 0, heard: 'handled' },
            { from: 8, to: 16, at: 0, args: 1, heard: 'unheard' }] } : null),
        currentThread: ()=>thread,
        general: (/** @type {number[]} */ registers)=>registers,
        enter: (registers, _routine, { at, args })=>[...registers, at, args],
    });
    return { faults, run: (/** @type {{ name: string }} */ other)=>{
        thread = other;
    } };
}

test('a stretch is asked for at its own moment, and goes on where it says', ()=>{
    const { faults } = setup();
    assert.deepEqual(faults('handled', 0x1007, [7]), [7, 0x1020, 0]);
    assert.equal(faults('unheard', 0x1007, [7]), null);
    assert.deepEqual(faults('unheard', 0x1008, [7]), [7, 0x1000, 1]);
    assert.equal(faults('handled', 0x1008, [7]), null);
    assert.equal(faults('handled', 0x1010, [7]), null, 'past both');
    assert.equal(faults('handled', 0x2000, [7]), null, 'no routine of ours');
});

test('an unheard fault is the program\'s once it has come 1024 times with nothing changed, and is'
    + ' counted anew from there; any change, or another thread, is another count', ()=>{
    const { faults, run } = setup();
    const times = (/** @type {number[]} */ registers)=>{
        let count = 0;
        while (count < 5000 && faults('unheard', 0x1008, registers) !== null)
        {
            count++;
        }
        return count;
    };
    assert.equal(times([1, 2]), 1024);
    assert.equal(times([1, 2]), 1024, 'the program has had it: anew');
    // An hour of races, each on a list that has moved since.
    for (let sequence = 0; sequence < 5000; sequence++)
    {
        assert.notEqual(faults('unheard', 0x1008, [1, sequence]), null);
    }
    for (let i = 0; i < 1000; i++)
    {
        faults('unheard', 0x1008, [3, 3]);
    }
    run({ name: 'two' });
    assert.equal(times([3, 3]), 1024, 'its own count');
});
