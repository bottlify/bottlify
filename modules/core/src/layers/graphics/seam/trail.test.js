/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The trail a ring's routines keep behind it (`TRAIL`): how far the ring is whole, and the
 * records the host has to look at. The host's reading of both is held against a writer that
 * does what the routines do, a store at a time, in seeded orders: a thread of another executor
 * goes on writing while the ring is taken, between any two of the reader's own steps.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCommandReader, placeCommandRing } from './shadow.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { COMMAND, SHADOW, TRAIL } from './block.js';

const BLOCK = 0x1000;
const RING = 0x10000;
const BYTES = 1 << 18;
const ARGS = COMMAND.ARGS / 4;

/** A seeded source of numbers below `n` (mulberry32). @param {number} seed */
const random = seed=>{
    let state = seed + 1;
    /** @param {number} n */
    return n=>{
        state = (state + 0x6d2b79f5) | 0;
        let mixed = Math.imul(state ^ (state >>> 15), state | 1);
        mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
        return ((mixed ^ (mixed >>> 14)) >>> 0) % n;
    };
};

/**
 * A run of a writer and a reader over one ring.
 *
 * @param {number} seed @param {boolean} placed  the ring read where it lies in shared memory
 */
function exchange(seed, placed){
    const below = random(seed);
    const ram = new Uint8Array(new SharedArrayBuffer(RING + BYTES + TRAIL.SIZE));
    const words = new Uint32Array(ram.buffer);
    const port = portOver(ram);
    const word = (/** @type {number} */ address)=>address / 4;
    /** Every record written, by its number: where the reader should find it listed. */
    const written = { records: 0, whole: 0, listed: /** @type {boolean[]} */ ([]) };
    const seen = { records: 0, runs: 0, walked: 0, listed: 0, over: 0, mostSince: 0 };
    /** Entries listed since the ring was last taken. */
    let since = 0;
    /**
     * A routine: what it stores, one store a step.
     *
     * @param {number} length  in words @param {boolean} looked
     */
    function* routine(length, looked){
        const head = words[word(BLOCK + SHADOW.COMMAND_HEAD)];
        if (head + length * 4 > BYTES)
        {
            return;
        }
        words[word(BLOCK + SHADOW.COMMAND_HEAD)] = head + length * 4;
        yield;
        const at = word(RING + head);
        assert.equal(words[at + 1], 0, 'space taken is clear');
        words[at] = looked ? 1 : 2;
        words[at + ARGS] = written.records;
        written.listed.push(looked);
        written.records++;
        yield;
        const trail = word(RING + BYTES);
        words[trail + TRAIL.CALLS / 4]++;
        if (looked)
        {
            const entry = words[trail + TRAIL.LISTED / 4] & (TRAIL.ENTRIES - 1);
            words[trail + TRAIL.AT / 4 + entry] = head;
            yield;
            words[trail + TRAIL.LISTED / 4]++;
            since++;
            yield;
        }
        words[at + 1] = length * 4;
        yield;
        words[trail + TRAIL.DONE / 4] = head + length * 4;
        written.whole++;
    }
    /** @type {Generator<undefined, void> | null} */
    let inside = null;
    /** Whether every record is a short one to look at: more of them than the list holds. */
    let flooding = false;
    /** Some of a routine's stores, or of several. @param {number} steps */
    const write = steps=>{
        for (let step = 0; step < steps; step++)
        {
            inside ??= flooding ? routine(ARGS + 1, true)
                : routine(ARGS + 1 + below(4), below(3) === 0);
            if (inside.next().done)
            {
                inside = null;
            }
        }
    };
    /** The writer goes on at any step of the reader's, until it is told to end. */
    const goesOn = { value: true };
    const meanwhile = ()=>write(goesOn.value && below(4) === 0 ? below(12) : 0);
    /** @param {number} address @param {number} was @param {number} now */
    const compareExchange32 = (address, was, now)=>{
        meanwhile();
        const found = port.compareExchange32(address, was, now);
        meanwhile();
        return found;
    };
    const guest = { ...port, compareExchange32 };
    placeCommandRing(BLOCK, RING, guest, BYTES);
    const reader = createCommandReader({ block: BLOCK, ring: RING, bytes: BYTES, guest,
        trailed: true, ...placed ? { shared: ()=>ram, placedRun: address=>address } : {},
        refuse: detail=>assert.fail(detail),
        take: (records, listed)=>{
            meanwhile();
            const run = new Uint32Array(records.length / 4);
            const bytes = new Uint8Array(run.buffer);
            bytes.set(placed ? /** @type {Uint8Array} */ (records) : port.snapshot(
                /** @type {any} */ (records).address, records.length));
            /** @type {number[]} */
            const walked = [];
            for (let at = 0; at < run.length; at += run[at + 1] / 4)
            {
                assert.ok(run[at + 1] >= (ARGS + 1) * 4, 'a whole record');
                assert.equal(run[at + ARGS], seen.records, 'the next record written');
                if (written.listed[seen.records])
                {
                    walked.push(at);
                }
                seen.records++;
            }
            seen.runs++;
            if (listed === null)
            {
                seen.walked++;
                assert.ok(since > TRAIL.ENTRIES, `a list of ${since} entries was given up`);
            }
            else
            {
                assert.deepEqual([...listed.at.subarray(0, listed.count)], walked,
                    'the list is what a walk finds');
                seen.listed += listed.count;
            }
            meanwhile();
            return 0;
        } });
    let heads = 0;
    for (let turn = 0; turn < 60; turn++)
    {
        since = 0;
        const before = words[word(BLOCK + SHADOW.COMMAND_HEAD)];
        // Now and then as much as the ring holds, more than the list does.
        flooding = below(10) === 0;
        write(flooding ? 150000 : below(3000));
        reader.take();
        heads += words[word(BLOCK + SHADOW.COMMAND_HEAD)] < before ? 1 : 0;
        // The writer stands: what it had finished meanwhile is there at the next look, with
        // no record after it to say so.
        goesOn.value = false;
        reader.take();
        goesOn.value = true;
        assert.equal(seen.records, written.whole, 'all that is whole');
    }
    // The routine under way ends, and all there is is taken.
    goesOn.value = false;
    for (const last of inside ?? [])
    {
        assert.equal(last, undefined);
    }
    since = 0;
    reader.take();
    assert.equal(seen.records, written.records, 'every record written was taken, once');
    return { ...seen, heads };
}

for (const placed of [true, false])
{
    test(`a trail says of a ring what a walk over it finds, the writer going on, ${placed
        ? 'read where it lies' : 'read through the port'}`, ()=>{
        const total = { walked: 0, listed: 0, heads: 0 };
        for (let seed = 0; seed < 12; seed++)
        {
            const run = exchange(seed, placed);
            total.walked += run.walked;
            total.listed += run.listed;
            total.heads += run.heads;
        }
        // Not vacuous: lists used, lists given up, rings begun again.
        assert.ok(total.listed > 1000 && total.walked > 3 && total.heads > 10,
            JSON.stringify(total));
    });
}
