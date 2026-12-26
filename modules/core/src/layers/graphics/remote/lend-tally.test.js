/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LendTally, lendPlay, lendTally } from './lend-tally.js';
import { createBorrower, createLender } from './lending.js';
import { lendingOver } from './lending.fixture.js';

/** The counts of a kind that are not zero. @param {LendTally} tally @param {string} kind */
const counted = (tally, kind)=>Object.fromEntries(Object.entries(tally.kinds[kind] ?? {})
    .filter(([, count])=>count !== 0));

test('a piece is told by what was lent before it, not read yet', ()=>{
    let time = 0;
    const tally = new LendTally(()=>time);
    const [read, written] = [new Set(), new Set()];
    const lender = { settled: (/** @type {number} */ lend)=>read.has(lend),
        readsInPlace: (/** @type {number} */ lend)=>!read.has(lend) && !written.has(lend) };
    assert.deepEqual(lendPlay(true, tally), [], 'nothing before');
    /** @param {number} lend @param {number} from @param {number} length @param {string} kind */
    const lent = (lend, from, length, kind)=>tally.lent(lender, lend, from, length, kind);
    lent(1, 0x1000, 0x100, 'first');
    lent(2, 0x1040, 0x40, 'inside');
    lent(3, 0x1000, 0x100, 'whole again');
    lent(4, 0x10f0, 0x20, 'half in');
    lent(5, 0x1110, 0x10, 'after it');
    lent(6, 0x1121, 0x10, 'a byte apart');
    assert.deepEqual(counted(tally, 'inside'),
        { lends: 1, bytes: 0x40, within: 1, withinBytes: 0x40 });
    assert.equal(counted(tally, 'whole again').within, 1);
    assert.deepEqual(counted(tally, 'half in'), { lends: 1, bytes: 0x20 });
    assert.deepEqual(counted(tally, 'after it'),
        { lends: 1, bytes: 0x10, next: 1, nextBytes: 0x10 });
    assert.deepEqual(counted(tally, 'a byte apart'), { lends: 1, bytes: 0x10 });
    // Written since: what the worker reads of the first is the bytes as they were.
    [1, 2, 3].forEach(lend=>written.add(lend));
    lent(7, 0x1040, 0x40, 'written');
    assert.deepEqual(counted(tally, 'written'),
        { lends: 1, bytes: 0x40, stale: 1, staleBytes: 0x40 });
    // Read: nothing of it is out.
    [1, 2, 3, 7].forEach(lend=>read.add(lend));
    lent(8, 0x1040, 0x40, 'read');
    assert.deepEqual(counted(tally, 'read'), { lends: 1, bytes: 0x40 });
    time = 2000;
    const lines = lendPlay(false, tally);
    assert.match(lines[0], /over 2\.0 s: 8 pieces, 1 KiB: within one not read yet 2 \(25\.0 %/);
    assert.equal(lines.length, 9);
    assert.deepEqual(lendPlay(undefined, tally), [], 'off');
});

test('nothing lent is not measured, not zero', ()=>{
    const tally = new LendTally(()=>0);
    lendPlay(true, tally);
    assert.match(lendPlay(undefined, tally)[0], /not measured/);
});

test('a lender tells it of each piece while it is on, and of none while it is off', async()=>{
    const { run, ram, lending, frames, placed, borrowing } = await lendingOver(1 << 16, -1);
    const lender = createLender({ lending, identity: run.identity, ramAt: ram.byteOffset,
        ramBytes: ram.length, frames, lost: detail=>assert.fail(detail) });
    const borrower = createBorrower(lending, placed, borrowing);
    lender.lend(0x100, 0x100, 'before');
    lendPlay(true);
    try
    {
        const whole = lender.lend(0x400, 0x100, 'a');
        lender.lend(0x410, 0x10, 'b');
        lender.claim(0x400, 0x100);
        lender.lend(0x410, 0x10, 'c');
        assert.ok(borrower.lends.borrow(whole, ()=>{}));
        lender.lend(0x480, 0x10, 'd');
        assert.deepEqual([lendTally.kinds.before, counted(lendTally, 'a').lends,
            counted(lendTally, 'b').within, counted(lendTally, 'c').stale,
            counted(lendTally, 'd')], [undefined, 1, 1, 1, { lends: 1, bytes: 0x10 }]);
    }
    finally
    {
        lendPlay(false);
    }
    lender.lend(0x800, 0x10, 'after');
    assert.deepEqual(lendTally.kinds, {});
});
