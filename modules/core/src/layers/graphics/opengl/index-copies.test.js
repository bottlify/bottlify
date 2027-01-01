/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MOST_RESTED, createIndexCopies } from './index-copies.js';
import { seeded } from '../gpu-programs.fixture.js';

/** A run's memory that says what is out. */
function memory(){
    /** @type {Map<number, number>} */
    const out = new Map();
    let next = 64;
    let places = 0;
    return { out, places: ()=>places,
        place(/** @type {number} */ bytes){
            places++;
            const at = next;
            next += bytes;
            out.set(at, bytes);
            return at;
        },
        give(/** @type {number} */ at){
            assert.ok(out.delete(at), 'given back once');
        } };
}

test('a program of new lists each frame takes nothing of the run\'s memory once settled', ()=>{
    const run = memory();
    const copies = createIndexCopies(run);
    const next = seeded(5);
    const lengths = Array.from({ length: 100 }, ()=>6 + next(9000));
    let held = lengths.map(length=>copies.take(length));
    const settled = run.places();
    for (let frame = 0; frame < 20; frame++)
    {
        held.forEach(copies.rest);
        held = lengths.map(length=>copies.take(length));
    }
    assert.equal(run.places(), settled);
    assert.equal(new Set(held).size, 100, 'each has its own');
    held.forEach((copy, k)=>assert.ok(copy.size >= lengths[k] && copy.size % 4 === 0));
});

test('no two lists have one copy, no more rests than may, and all goes back on close', ()=>{
    const run = memory();
    const copies = createIndexCopies(run);
    const next = seeded(7);
    /** @type {ReturnType<typeof copies.take>[]} */
    const held = [];
    for (let step = 0; step < 5000; step++)
    {
        if (held.length === 0 || next(2) === 0)
        {
            const length = 1 + next(1 << 1 + next(19));
            const copy = copies.take(length);
            assert.ok(copy.size >= length && copy.owner === null);
            assert.ok(!held.includes(copy));
            copy.owner = held;
            held.push(copy);
        }
        else
        {
            copies.rest(held.splice(next(held.length), 1)[0]);
        }
        const out = [...run.out.values()].reduce((sum, bytes)=>sum + bytes, 0);
        assert.ok(out - held.reduce((sum, { size })=>sum + size, 0) <= MOST_RESTED);
    }
    held.forEach(copies.rest);
    copies.close();
    assert.equal(run.out.size, 0);
});
