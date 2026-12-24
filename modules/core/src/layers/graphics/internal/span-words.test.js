/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { portOver } from '../../memory/pointers.fixture.js';
import { settledBytes } from '../opengl/allocation.fixture.js';
import { GuestSpan } from './guest-span.js';
import { SpanWords } from './span-words.js';

// A number handed between two functions is made on the heap only where neither is taken into
// the other, as in a browser before its last compiler.
setFlagsFromString('--no-turbo-inlining');
setFlagsFromString('--no-maglev-inlining');

// Above 2^31, where node too makes an address handed to a call on the heap.
const BASE = 0xc0000000;
const COUNT = 10_000;

/**
 * A port over random words from `BASE`, which says where they lie or, `apart`, does not;
 * `runs` counts the runs of dwords the port read.
 *
 * @param {boolean} apart
 */
const wordsAt = apart=>{
    const values = Uint32Array.from({ length: COUNT }, (_, k)=>Math.imul(k + 1, 0x9e3779b1) >>> 0);
    const bytes = new Uint8Array(values.buffer);
    const held = new Int32Array(values.buffer);
    const seen = { runs: 0 };
    /** @type {Partial<import('../../../system/port.js').PortMemory>} */
    const memory = { readU32sInto: (address, count, into)=>{
        seen.runs++;
        for (let k = 0; k < count; k++)
        {
            into[k] = held[(address - BASE) / 4 + k];
        }
    } };
    if (!apart)
    {
        memory.placedWords = (address, count, into)=>{
            into.words = held;
            into.at = (address - BASE) / 4;
            return into.at + count <= COUNT;
        };
    }
    return { values, seen, guest: portOver(bytes, memory, 4, BASE) };
};

for (const apart of [false, true])
{
    test(`a span's words by their index are its memory's, in and out of order and past its end,`
        + ` ${apart ? 'copied by the port' : 'copied where they lie'}`, ()=>{
        const { values, guest, seen } = wordsAt(apart);
        const near = new SpanWords().of(new GuestSpan(guest, BASE + 40, COUNT * 4 - 40 - 6));
        const length = COUNT - 10 - 2;
        let seed = 9;
        const next = (/** @type {number} */ n)=>{
            seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
            return (seed >>> 8) % n;
        };
        const want = (/** @type {number} */ k)=>(k >= 0 && k < length ? values[k + 10] : 0);
        for (let step = 0; step < 4000; step++)
        {
            const index = next(3) ? next(length + 50) : step;
            assert.equal(near.at(index), want(index), `word ${index}`);
            const count = next(4) ? next(40) : next(6000);
            const into = new Uint32Array(count + 1).fill(7);
            near.copy(index, count, into);
            assert.deepEqual(into, Uint32Array.from({ length: count + 1 }, (_, k)=>
                (k < count ? want(index + k) : 7)), `${count} words from ${index}`);
        }
        assert.equal(near.at(-1), 0);
        // Laid again: nothing of the span before is answered.
        values[10] = 123;
        assert.equal(near.of(new GuestSpan(guest, BASE + 40, 8)).at(0), 123);
        assert.equal(near.at(2), 0);
        assert.equal(seen.runs > 0, apart, 'by the port alone where they lie apart');
    });
}

test('a walk from head to head copies the heads, not the thousand words each carries', ()=>{
    const { values, guest } = wordsAt(false);
    const asked = { words: 0 };
    const placed = guest.placedWords;
    guest.placedWords = (address, count, into)=>{
        asked.words += count;
        return placed(address, count, into);
    };
    const near = new SpanWords().of(new GuestSpan(guest, BASE, COUNT * 4));
    for (let at = 0; at < COUNT; at += 1000)
    {
        assert.deepEqual([near.at(at), near.at(at + 5)], [values[at], values[at + 5]]);
    }
    assert.ok(asked.words <= 10 * 32, `${asked.words} words copied for ten heads of six`);
    const into = new Uint32Array(1000);
    near.copy(2000, 1000, into);
    assert.deepEqual(into, values.slice(2000, 3000));
    assert.ok(asked.words <= 10 * 32 + 1000, 'a run is copied once, where it goes');
});

test('a walk through short records asks where they lie once for many of them', ()=>{
    const { values, guest } = wordsAt(false);
    const asked = { times: 0, words: 0 };
    const placed = guest.placedWords;
    guest.placedWords = (address, count, into)=>{
        asked.times++;
        asked.words += count;
        return placed(address, count, into);
    };
    const near = new SpanWords().of(new GuestSpan(guest, BASE, COUNT * 4));
    const args = new Uint32Array(8);
    for (let at = 0; at + 10 <= COUNT; at += 10)
    {
        assert.equal(near.at(at), values[at]);
        near.copy(at + 2, 8, args);
        assert.deepEqual(args, values.slice(at + 2, at + 10));
    }
    assert.ok(asked.times < 100, `${asked.times} asks for a thousand records`);
    assert.ok(asked.words < COUNT * 1.2, `${asked.words} words copied of ${COUNT}`);
});

test('a walk of a span above 2 GiB makes no number a word', async()=>{
    const { guest, values } = wordsAt(false);
    // The words read alone are a record's slot and length, small.
    for (let at = 0; at < COUNT; at += 4)
    {
        values[at] = at;
    }
    const near = new SpanWords();
    const span = new GuestSpan(guest, BASE, COUNT * 4);
    const args = new Uint32Array(4);
    let lengths = 0;
    const walk = ()=>{
        near.of(span);
        for (let at = 0; at + 4 <= COUNT; at += 4)
        {
            lengths = lengths + near.at(at) & 0xffff;
            near.copy(at, 4, args);
        }
    };
    for (let k = 0; k < 20; k++)
    {
        walk();
    }
    const bytes = await settledBytes(walk, COUNT);
    assert.ok(bytes <= COUNT, `${(bytes / COUNT).toFixed(2)} bytes a word`);
});
