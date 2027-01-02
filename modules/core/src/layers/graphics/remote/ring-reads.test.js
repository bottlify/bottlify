/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A command ring the graphics worker reads too, behind the program's side (`ring-reads.js`): what
 * it finds there is each run as it was handed on, however far behind it is; a program a whole round
 * ahead of it has its calls made by the host and waits for nobody; a run nobody recorded is read by
 * this side in its turn; and the ring's memory is given back only once the worker is done with it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { portOver } from '../../memory/pointers.fixture.js';
import { putBytes } from '../internal/guest-span.js';
import { COMMAND, SHADOW } from '../seam/block.js';
import { createCommandReader } from '../seam/shadow.js';
import { createRingRuns } from './ring-reads.js';
import { NumberList } from '../internal/number-list.js';
import { OP, createReader } from './wire.js';
import { writerOverRing } from './wire.fixture.js';

const [BLOCK, RING_AT, UP, BYTES, SLACK] = [0x1000, 0x3000, 0x10000, 4096, 512];

/** @param {(n: number) => number} below */
function made(below){
    const memory = new WebAssembly.Memory({ initial: 3, maximum: 3, shared: true });
    const ram = new Uint8Array(memory.buffer);
    const words = new Int32Array(memory.buffer);
    const at = (/** @type {number} */ place)=>(UP + place) / 4;
    words[at(BLOCK + SHADOW.COMMAND_BYTES)] = BYTES;
    /** What the worker was sent and has not played. @type {(() => void)[]} */
    const sent = [];
    const runs = createRingRuns({ memory });
    const writer = writerOverRing();
    const objects = [{}, null, {}];
    const named = (/** @type {number} */ number)=>objects[number];
    const reads = createReader({ ref: named, service: ()=>null, run: 'commands' });
    const none = new NumberList();
    let played = 0;
    const fails = { here: false, there: false };
    /** @type {string[]} */
    const others = [];
    /** @type {string[]} */
    const refused = [];
    const carrier = { ended: ()=>false };
    const reader = createCommandReader({ block: BLOCK, ring: RING_AT, bytes: BYTES, slack: SLACK,
        shared: ()=>ram, placedRun: address=>address + UP, marks: SHADOW.READER, farRead: true,
        ringMemory: ()=>memory, guest: portOver(ram.subarray(UP)),
        refuse: detail=>void refused.push(detail),
        take: records=>{
            const { hand } = /** @type {import('../internal/guest-span.js').GuestSpan} */ (records);
            assert.ok(hand);
            // Now and then a run that is recorded nowhere, as one made inside another call.
            if (below(6) === 0)
            {
                return 1;
            }
            const copy = new Uint8Array(records.length);
            putBytes(copy, 0, records, 0, copy.length);
            const many = below(4);
            const names = Array.from({ length: many }, (_, k)=>objects[k % 3]);
            writer.names(names, one=>objects.indexOf(one));
            writer.ran(7, hand.run, true, many, null, none, none);
            const batch = writer.give();
            hand.sent(carrier, null);
            sent.push(()=>reads.read(batch.buffer, call=>{
                assert.equal(call.op, OP.RUN);
                runs.play(call, ()=>{
                    const [within, list, from, to] = /** @type {any[]} */ (call.a);
                    played++;
                    assert.deepEqual([call.t, call.m, call.op, list ?? []],
                        [7, 'commands', OP.CALL, names]);
                    Buffer.compare(within.slice(from, to), copy) === 0
                        || others.push(`run ${played}`);
                    if (fails.there)
                    {
                        throw new Error('the worker\'s');
                    }
                });
            }, batch.length));
            if (fails.here)
            {
                throw new Error('this side\'s');
            }
            return 1;
        } });
    let number = 0;
    return { words, at, sent, runs, played: ()=>played, fails, others, refused, carrier, reader,
        /** A record as a routine writes it, where the limit leaves room: else the host's call. */
        write(length = 8 + 4 * below(100)){
            const head = words[at(BLOCK + SHADOW.COMMAND_HEAD)];
            if (head + length > words[at(BLOCK + SHADOW.COMMAND_BYTES)])
            {
                return false;
            }
            const mine = words.subarray(at(RING_AT + head), at(RING_AT + head + length));
            assert.ok(mine.every(one=>one === 0), 'its room was read and is zeros');
            words[at(BLOCK + SHADOW.COMMAND_HEAD)] = head + length;
            mine.fill(++number);
            mine[COMMAND.BYTES / 4] = length;
            return true;
        } };
}

/** @param {number} seed */
const numbers = seed=>(/** @type {number} */ n)=>
    ((seed = Math.imul(seed, 1103515245) + 12345 >>> 0) >>> 8) % n;

for (const lag of [1, 3, 40])
{
    test(`a worker up to ${lag} records behind finds every run where it lies`, ()=>{
        const below = numbers(lag);
        const one = made(below);
        let full = 0;
        for (let step = 0; step < 20_000; step++)
        {
            full += one.write() ? 0 : 1;
            below(3) === 0 && one.reader.take();
            while (one.sent.length > lag || one.sent.length > 0 && below(4) === 0)
            {
                one.sent.shift()?.();
            }
        }
        assert.deepEqual(one.others, []);
        assert.deepEqual(one.refused, []);
        assert.ok(one.played() > 3000, `${one.played()} runs`);
        assert.ok(one.runs.figures.placed > 20 * BYTES);
        lag === 40 && assert.ok(full > 100, 'the program came upon a full ring');
    });
}

test('a program a round ahead of a worker that stands has its calls made by the host, and goes on'
    + ' in the ring once the worker does', ()=>{
    const below = numbers(5);
    const one = made(below);
    let refused = 0;
    for (let step = 0; step < 500; step++)
    {
        refused += one.write(400) ? 0 : 1;
        // Returns at once, whatever the worker does.
        one.reader.take();
    }
    assert.ok(refused > 450, `${refused} calls were the host's`);
    one.sent.splice(0).forEach(play=>play());
    one.reader.take();
    assert.equal(one.write(400), true);
    assert.deepEqual(one.others, []);
});

test('the ring\'s memory is given back once the worker is done with it, or has ended', ()=>{
    const below = numbers(7);
    for (const ends of [false, true])
    {
        const one = made(below);
        for (let n = 0; n < 8; n++)
        {
            one.write(64);
            one.reader.take();
        }
        assert.ok(one.sent.length > 0);
        let waits = 0;
        const over = one.reader.close(wait=>{
            waits++;
            ends ? one.carrier.ended = ()=>true : one.sent.shift()?.();
            return ends || wait();
        });
        assert.equal(over, true);
        assert.ok(waits > 0);
        assert.equal(one.sent.length > 0, ends);
        assert.deepEqual(one.others, []);
    }
});

test('a run that fails on either side is read through once, and the ring goes on', ()=>{
    const below = numbers(11);
    const one = made(below);
    for (let step = 0; step < 4000; step++)
    {
        one.write();
        one.fails.here = below(5) === 0;
        try
        {
            one.reader.take();
        }
        catch (e){
            assert.match(String(e), /this side's/);
        }
        one.fails.there = below(5) === 0;
        while (one.sent.length > 2)
        {
            const play = /** @type {() => void} */ (one.sent.shift());
            one.fails.there ? assert.throws(play, /the worker's/) : play();
        }
    }
    assert.deepEqual([one.others, one.refused], [[], []]);
    assert.ok(one.played() > 2500 && one.runs.figures.placed > 20 * BYTES, `${one.played()} runs`);
});
