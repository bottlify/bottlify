/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NumberList } from '../internal/number-list.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { lendingOver } from './lending.fixture.js';
import { createBorrower, createLender } from './lending.js';
import { createPromised } from './promised.js';

/** What a map with a promise left, lent over a run's memory, and who reads it. */
async function lending(){
    const { run, ram, lending: shared, placed, borrowing } = await lendingOver();
    const lender = createLender({ lending: shared, identity: run.identity,
        ramAt: ram.byteOffset, ramBytes: ram.length, lost: assert.fail });
    const borrower = createBorrower(shared, placed, borrowing);
    const state = { checked: false, said: /** @type {string[]} */ ([]) };
    const promised = createPromised({ lender, guest: portOver(ram), checked: ()=>state.checked,
        broken: detail=>state.said.push(detail) });
    const into = new NumberList();
    return { ram, lender, state, promised,
        /** Each lend made of a call that reads the ranges, an address, a length and a slot.
         * @param {object} of @param {[number, number][]} ranges */
        lent(of, ...ranges){
            into.clear();
            const taken = ranges.map(([address, length])=>promised.read(of, address, length));
            const bytes = promised.lend(into, assert.fail);
            return { taken, bytes, lends: Array.from({ length: into.length / 3 }, (_, at)=>
                [into.at(at * 3), into.at(at * 3 + 1), into.at(at * 3 + 2)]) };
        },
        /** What the side that draws finds of a lend. @param {number[]} lend */
        read([address, length, slot]){
            /** @type {number[]} */
            const found = [];
            assert.ok(borrower.lends.borrow(slot, (bytes, offset, size)=>{
                found.push(...bytes.subarray(offset, offset + size));
            }), `a lend of ${length} at 0x${address.toString(16)}`);
            return found;
        } };
}

test('what a map promised is read where it lies, and a write beside it makes no copy', async()=>{
    const { ram, lender, lent, read } = await lending();
    ram.fill(1, 0x1000, 0x1040);
    const { lends, bytes } = lent({}, [0x1000, 0x20], [0x1020, 0x20]);
    assert.equal(bytes, 0x40);
    assert.equal(lends.length, 1, 'two storages one after another go as one');
    ram.fill(2, 0x1040, 0x1100);
    assert.ok(lender.readsInPlace(lends[0][2]), 'nothing was claimed');
    assert.ok(lender.reader.reads(0x1000, 0x20) >= 0, 'and it is said to be unread');
    assert.deepEqual(read(lends[0]), new Array(0x40).fill(1));
    assert.ok(lender.reader.reads(0x1000, 0x20) < 0);
});

test('a promise broken is said once, and its buffer alone is believed no more', async()=>{
    const { ram, state, lent, read } = await lending();
    state.checked = true;
    const [one, other] = [{}, {}];
    const first = lent(one, [0x1000, 0x20]);
    lent(other, [0x3000, 0x20]);
    // More of the buffer, where nothing was lent: as it promised.
    ram.fill(3, 0x1020, 0x1040);
    assert.deepEqual(lent(one, [0x1020, 0x20]).taken, [true]);
    assert.deepEqual(state.said, []);
    // Read, it may be written.
    first.lends.forEach(read);
    ram.fill(4, 0x1000, 0x1020);
    assert.deepEqual(lent(other, [0x3040, 0x20]).taken, [true]);
    assert.deepEqual(state.said, []);
    ram[0x1030] = 9;
    assert.deepEqual(lent(one, [0x1060, 0x20]).taken, [false]);
    assert.equal(state.said.length, 1);
    assert.match(state.said[0], /0x1020 mapped with a promise/);
    ram[0x1031] = 9;
    assert.deepEqual(lent(one, [0x1080, 0x20]).taken, [false]);
    assert.deepEqual(lent(other, [0x3080, 0x20]).taken, [true]);
    assert.equal(state.said.length, 1);
});
