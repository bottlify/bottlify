/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RoomRefused, createMemory } from '@bottlify/cellar';
import { KIND, openRingIn, openRingOut, placeRings, ringsAt } from './ring.js';
import { ownRings } from './ring-fixtures.js';
import { createReader } from './wire.js';

const NONE = ()=>undefined;

/**
 * A ring's two ends, what the reading end took kept as copies with their kind,
 * number and time, and where each body lay. The writer, waiting for room, reads
 * what the reader takes: both ends are this thread.
 *
 * @param {import('@bottlify/cellar').RingMemory} memory
 * @param {(kind: number) => boolean | void} [answer]
 * @param {import('./ring.js').GatherRun | null} [run]  where a record in parts is gathered
 */
function pairOver(memory, answer = ()=>true, run = null){
    /** @type {{ kind: number, bytes: Uint8Array, number: number, time: number, shared: boolean,
     *     start: number }[]} */
    const taken = [];
    const into = openRingIn(memory, (kind, buffer, start, length, number, time)=>{
        taken.push({ kind, bytes: new Uint8Array(buffer, start, length).slice(), number, time,
            shared: buffer === memory.data.buffer, start });
        return answer(kind);
    }, run);
    const out = openRingOut(memory, { whileFull: ()=>{
        into.drain();
    } });
    return { memory, out, into, taken };
}

/**
 * A ring of `capacity` with a room bell, as a root's ring of calls has.
 *
 * @param {number} capacity
 */
const ringOf = capacity=>ownRings({ calls: capacity, replies: 64 }).calls;

/** @param {number} capacity @param {(kind: number) => boolean | void} [answer] */
const pair = (capacity, answer)=>pairOver(ringOf(capacity), answer);

/** @param {number} length @param {number} seed */
const bytesOf = (length, seed)=>Uint8Array.from({ length }, (_, at)=>(at * 7 + seed) & 0xff);

test('a batch is built where it is read, its bytes at a multiple of eight, and read in order',
    ()=>{
        const { out, into, taken } = pair(64 << 10);
        const reader = createReader({ ref: NONE, service: NONE });
        for (let batch = 0; batch < 40; batch++)
        {
            out.writer.value(new Float64Array([batch, batch / 2]), NONE);
            out.writer.value(`batch ${batch}`, NONE);
            out.publish(KIND.BATCH, 1000 + batch);
            into.drain();
        }
        assert.equal(taken.length, 40);
        assert.equal(out.figures().records, 40);
        assert.equal(out.figures().waited, 0, 'the reader kept up: no wait for room');
        for (const [batch, record] of taken.entries())
        {
            assert.equal(record.shared, true);
            assert.equal(record.start % 8, 0);
            assert.equal(record.time, 1000 + batch);
            const view = record.bytes;
            // The value's own Float64Array needs its eight-aligned place.
            assert.deepEqual([...reader.value(view.buffer, view.length)], [batch, batch / 2]);
        }
    });

test('a batch up to the longest record lies whole in the run\'s memory, however it grew, and is'
    + ' read there: neither end makes a buffer of its own', async()=>{
    const run = await createMemory({ memory: { hot: 4 << 20 } });
    const { out, into, taken } = pairOver(placeRings(run, { calls: 1 << 20, replies: 64 }).calls);
    /** @type {number[]} */
    const made = [];
    const Buffer = globalThis.ArrayBuffer;
    /** @type {any} */ (globalThis).ArrayBuffer = class extends /** @type {any} */ (Buffer) {
        /** @param {number} length @param {any} [options] */
        constructor(length, options){
            super(length, options);
            made.push(this.byteLength);
        }
    };
    try
    {
        // Read only as the writer waits: the last finds no room for itself before the
        // ring's end, nor at its start until the reader frees it, and goes nowhere else.
        for (const [batch, length] of [450 << 10, 300 << 10, 270 << 10].entries())
        {
            out.writer.value(bytesOf(length, batch), NONE);
            out.publish(KIND.BATCH, batch);
        }
        into.drain();
    }
    finally
    {
        globalThis.ArrayBuffer = Buffer;
    }
    assert.deepEqual(made, [], 'no buffer made beside the run\'s memory');
    assert.equal(taken.length, 3);
    assert.equal(out.figures().parts, 0, 'every batch whole in one record');
    for (const record of taken)
    {
        assert.equal(record.shared, true, 'read where it was written, in the run\'s memory');
    }
    const reader = createReader({ ref: NONE, service: NONE });
    assert.deepEqual(reader.value(taken[2].bytes.buffer, taken[2].bytes.length),
        bytesOf(270 << 10, 2));
    out.close();
});

test('a batch longer than a record goes as parts and is read whole, gathered in a place of the'
    + ' run\'s memory placed anew, larger, as a batch outgrows it, and given back at the close',
async()=>{
    const run = await createMemory({ memory: { hot: 4 << 20 } });
    const used = ()=>run.figures().places.small.used + run.figures().places.runBytes;
    const memory = placeRings(run, { calls: 16 << 10, replies: 64 }).calls;
    const before = used();
    const { out, into, taken } = pairOver(memory, undefined, run);
    const ring = { from: memory.data.byteOffset, to: memory.data.byteOffset + memory.data.length };
    const long = bytesOf(50 << 10, 5);
    const longer = bytesOf(130 << 10, 6);
    out.writer.value(long, NONE);
    out.publish(KIND.BATCH, 7);
    into.drain();
    out.writer.value(longer, NONE);
    out.publish(KIND.BATCH, 8);
    into.drain();
    assert.equal(taken.length, 2, 'the parts are one record to the reader');
    assert.deepEqual(taken.map(record=>[record.kind, record.time]), [[KIND.BATCH, 7],
        [KIND.BATCH, 8]]);
    assert.equal(out.figures().parts, 2);
    assert.ok(out.figures().waited > 0, 'longer than the ring, it waited for the reader');
    for (const record of taken)
    {
        assert.equal(record.shared, true, 'gathered in the run\'s memory, in no buffer of its own');
        assert.ok(record.start < ring.from || record.start >= ring.to, 'outside the ring');
    }
    const reader = createReader({ ref: NONE, service: NONE });
    assert.deepEqual(reader.value(taken[0].bytes.buffer, taken[0].bytes.length), long);
    assert.deepEqual(reader.value(taken[1].bytes.buffer, taken[1].bytes.length), longer);
    assert.ok(used() > before, 'the place gathered in is the run\'s, held while the ring is');
    into.close();
    assert.equal(used(), before, 'given back at the close');
});

test('a record there is no memory to gather is read once there is, and the reading ends past that',
    async t=>{
        const run = await createMemory({ memory: { hot: 4 << 20 } });
        const memory = placeRings(run, { calls: 16 << 10, replies: 64 }).calls;
        const { out, into, taken } = pairOver(memory, undefined, run);
        const { place } = run;
        let refused = 0;
        t.mock.method(run, 'place', (/** @type {number} */ bytes)=>{
            if (refused++ < 3)
            {
                throw new RoomRefused('no page', 'none');
            }
            return place.call(run, bytes);
        });
        out.writer.value(bytesOf(100, 1), NONE);
        out.publish(KIND.BATCH, 1);
        // In parts, with no place to gather it in at first: the loop asks again by itself.
        out.writer.value(bytesOf(10 << 10, 5), NONE);
        out.publish(KIND.BATCH, 2);
        const read = into.serve();
        while (taken.length < 2)
        {
            await new Promise(resolve=>setTimeout(resolve, 1));
        }
        assert.ok(refused > 3, `asked ${refused} times`);
        assert.deepEqual(taken.map(record=>record.time), [1, 2], 'in order, none lost');
        out.close();
        await read;
        into.close();
        run.close();

        const poor = await createMemory({ memory: { hot: 4 << 20 } });
        const other = pairOver(placeRings(poor, { calls: 16 << 10, replies: 64 }).calls,
            undefined, poor);
        t.mock.method(poor, 'place', ()=>{
            throw new RoomRefused('no page', 'none');
        });
        let ms = 0;
        t.mock.method(performance, 'now', ()=>ms);
        other.out.writer.value(bytesOf(10 << 10, 5), NONE);
        other.out.publish(KIND.BATCH, 1);
        assert.equal(other.into.drain(), 0);
        ms = 9_999;
        assert.equal(other.into.drain(), 0);
        ms = 10_000;
        assert.throws(()=>other.into.drain(), RoomRefused);
    });

test('a thread that blocks for a record looks again once there is memory to gather it', async t=>{
    const run = await createMemory({ memory: { hot: 4 << 20 } });
    const { out, into, taken } = pairOver(
        placeRings(run, { calls: 16 << 10, replies: 64 }).calls, undefined, run);
    const { place } = run;
    let refused = false;
    t.mock.method(run, 'place', (/** @type {number} */ bytes)=>{
        if (!refused)
        {
            refused = true;
            throw new RoomRefused('no page', 'none');
        }
        return place.call(run, bytes);
    });
    out.writer.value(bytesOf(10 << 10, 5), NONE);
    out.publish(KIND.BATCH, 1);
    // Its own time, which only a look and a sleep pass: on a loaded machine the ten milliseconds
    // were over before the thread came to sleep them.
    let now = 0;
    t.mock.method(performance, 'now', ()=>now += 0.01);
    // As a fence waits: a drain, then the bell, which memory given back does not ring.
    const waits = t.mock.method(Atomics, 'wait', (/** @type {any[]} */ ...given)=>{
        now += Number(given[3]);
        return 'timed-out';
    });
    for (let looks = 0; taken.length === 0 && looks < 3; looks++)
    {
        const seen = into.seen();
        into.drain();
        if (taken.length === 0)
        {
            into.wait(seen, 1000);
        }
    }
    assert.equal(taken.length, 1);
    const asked = waits.mock.calls.map(({ arguments: given })=>Number(given[3]));
    assert.ok(asked.length > 0 && asked.every(ms=>ms <= 10), `slept ${asked} ms at the most`);
    into.close();
    run.close();
});

test('a writer that finds no room serves its thread until the reader makes some, every record in'
    + ' order', ()=>{
    const { out, into, taken } = pair(8 << 10);
    for (let batch = 0; batch < 12; batch++)
    {
        out.writer.value(bytesOf(1500, batch), NONE);
        out.publish(KIND.BATCH, batch);
        if (batch === 6)
        {
            out.grew(4096, 2 ** 33);
        }
    }
    assert.ok(out.figures().waited > 0, 'the ring filled before the reader read');
    assert.ok(taken.length > 0 && taken.length < 13, 'what made room was read meanwhile');
    into.drain();
    assert.deepEqual(taken.map(record=>record.kind === KIND.GREW
        ? [...new Float64Array(record.bytes.slice().buffer)] : record.time),
    [0, 1, 2, 3, 4, 5, 6, [4096, 2 ** 33], 7, 8, 9, 10, 11]);
    const reader = createReader({ ref: NONE, service: NONE });
    for (const record of taken.filter(one=>one.kind === KIND.BATCH))
    {
        assert.deepEqual(reader.value(record.bytes.buffer, record.bytes.length),
            bytesOf(1500, record.time));
    }
});

test('a drain made from inside a record\'s handling is given nothing, and the records after it come'
    + ' once and in order', ()=>{
    /** @type {number[]} */
    const inside = [];
    const { out, into, taken } = pair(16 << 10, ()=>{
        assert.ok(taken.length < 50, 'the same record handed over again');
        inside.push(into.drain());
    });
    for (const time of [1, 2, 3])
    {
        out.writer.value(bytesOf(100, time), NONE);
        out.publish(KIND.BATCH, time);
    }
    assert.equal(into.drain(), 3);
    assert.deepEqual(taken.map(record=>record.time), [1, 2, 3]);
    assert.deepEqual(inside, [0, 0, 0]);
    into.close();
});

test('a record let go of by its handling is followed by those after it, read from inside'
    + ' it; one that is not, by none', ()=>{
    for (const lets of [false, true])
    {
        const memory = ringOf(4096);
        /** @type {string[]} */
        const order = [];
        const into = openRingIn(memory, (kind, buffer, start)=>{
            const number = new Uint8Array(buffer, start, 1)[0];
            order.push(`${number} in`);
            if (lets)
            {
                into.letGo();
            }
            into.drain();
            order.push(`${number} out`);
        });
        const out = openRingOut(memory);
        [1, 2, 3].forEach(number=>out.put(KIND.VALUE, Uint8Array.of(number), 0));
        into.drain();
        assert.deepEqual(order, lets ? ['1 in', '2 in', '3 in', '3 out', '2 out', '1 out']
            : ['1 in', '1 out', '2 in', '2 out', '3 in', '3 out']);
        assert.equal(into.unread(), false);
        out.put(KIND.VALUE, Uint8Array.of(4), 0);
        into.drain();
        assert.equal(order.at(-1), '4 out', 'the ring goes on');
    }
});

test('a handler that throws leaves its record to be read, and the ring still read', ()=>{
    let failing = true;
    const { out, into, taken } = pair(16 << 10, ()=>{
        if (failing)
        {
            throw new Error('not now');
        }
    });
    out.writer.value(bytesOf(100, 1), NONE);
    out.publish(KIND.BATCH, 1);
    assert.throws(()=>into.drain(), /not now/);
    failing = false;
    assert.equal(into.drain(), 1);
    assert.deepEqual(taken.map(record=>record.time), [1, 1]);
    into.close();
});

test('a record held past its taking keeps its bytes, and nothing after it is read until it is given'
    + ' back', ()=>{
    let hold = true;
    const memory = ringOf(64 << 10);
    const out = openRingOut(memory);
    /** @type {Uint8Array[]} */
    const views = [];
    const into = openRingIn(memory, (kind, buffer, start, length)=>{
        views.push(new Uint8Array(buffer, start, length));
        if (hold)
        {
            hold = false;
            return false;
        }
        return true;
    });
    out.writer.value(bytesOf(3000, 1), NONE);
    out.publish(KIND.BATCH, 0);
    into.drain();
    const kept = views[0].slice();
    for (let batch = 2; batch < 10; batch++)
    {
        out.writer.value(bytesOf(3000, batch), NONE);
        out.publish(KIND.BATCH, 0);
    }
    assert.equal(into.drain(), 0, 'the held record stops the reading');
    assert.equal(views.length, 1);
    assert.deepEqual(views[0], kept, 'what was written after did not reach its bytes');
    into.resume();
    assert.equal(views.length, 9, 'given back, the records after it are read');
});

test('a close ends the reader\'s serving, once what was written before is read', async t=>{
    const { out, into, taken } = pair(16 << 10);
    // Open, a ring's waits keep the process alive: closed however the test ends.
    t.after(()=>out.close());
    const served = into.serve();
    for (let batch = 1; batch < 4; batch++)
    {
        out.writer.value(bytesOf(1000, batch), NONE);
        out.publish(KIND.BATCH, batch);
    }
    out.writer.value(bytesOf(1000, 9), NONE);
    out.close();
    await served;
    assert.deepEqual(taken.map(record=>record.time), [1, 2, 3],
        'what was published before the close is read; what was held goes nowhere');
    assert.equal(out.closed(), true);
    assert.equal(into.closed(), true);
    assert.throws(()=>out.writer.value(bytesOf(10, 1), NONE), /closed/);
    assert.equal(out.publish(KIND.BATCH, 0), 0, 'nothing written, nothing sent');
});

test('a record that cannot be taken fails the serving, at once or after a wait', async t=>{
    for (const waits of [false, true])
    {
        const { out, into } = pair(16 << 10, ()=>{
            throw new Error('not played');
        });
        t.after(()=>out.close());
        const send = ()=>{
            out.writer.value(1, NONE);
            out.publish(KIND.BATCH, 0);
        };
        if (!waits)
        {
            send();
        }
        const served = into.serve();
        if (waits)
        {
            send();
        }
        await assert.rejects(served, /not played/);
    }
});

test('two offsets reopen both rings and the shared bell after memory growth', async()=>{
    const run = await createMemory({ memory: { hot: 4 << 20 } });
    const { places } = placeRings(run, { calls: 16384, replies: 4096 });
    assert.equal(places.length, 2);
    run.memory.grow(1);
    const { calls, replies } = ringsAt(run.memory, places);
    assert.equal(calls.roomBell?.index, replies.bell.index);
    assert.equal(calls.roomBell?.buffer === replies.bell.buffer, true);
    for (const at of places)
    {
        run.give(at);
    }
    run.close();
});

test('a refused second ring returns the first allocation to the run', async()=>{
    const run = await createMemory({ memory: { hot: 4 << 20 } });
    const used = ()=>run.figures().places.small.used + run.figures().places.runBytes;
    const before = used();
    let attempts = 0;
    assert.throws(()=>placeRings({ ...run, place(bytes){
        if (++attempts === 2)
        {
            throw new RangeError('second ring');
        }
        return run.place(bytes);
    } }), /second ring/);
    assert.equal(used(), before);
    run.close();
});

test('the loss of the thread playing a root ends both sides without a worker message', async()=>{
    const run = await createMemory({ memory: { hot: 4 << 20 } });
    const identity = run.identities.join();
    const { calls, replies, places } = placeRings(run);
    const out = openRingOut(calls, { identity: run.identity });
    const back = openRingIn(replies, NONE, run);
    openRingIn(calls, NONE, { ...run, identity });
    openRingOut(replies, { identity });
    assert.equal(out.closed(), false);
    assert.equal(back.closed(), false);
    run.identities.gone(identity.id);
    assert.equal(out.closed(), true);
    assert.equal(back.closed(), true);
    assert.throws(()=>out.grew(0, 1), /closed/);
    out.close();
    back.close();
    for (const at of places)
    {
        run.give(at);
    }
    run.close();
});

test('a sized multipart record needs one allocation, released after a held read', async()=>{
    const run = await createMemory({ memory: { hot: 4 << 20 } });
    const { calls, places } = placeRings(run, { calls: 4096, replies: 64 });
    /** @type {number[]} */
    const sizes = [];
    const used = ()=>run.figures().places.small.used + run.figures().places.runBytes;
    const before = used();
    const bytes = bytesOf(78001, 7);
    const into = openRingIn(calls, (kind, buffer, start, length)=>{
        assert.equal(kind, KIND.BATCH);
        assert.deepEqual(new Uint8Array(buffer, start, length), bytes);
        return false;
    }, { ...run, place(size){
        sizes.push(size);
        return run.place(size);
    } });
    const out = openRingOut(calls, { whileFull: ()=>into.drain() });
    out.put(KIND.BATCH, bytes, 42);
    into.drain();
    const held = into.released();
    assert.ok(held);
    assert.equal(into.released(), held);
    const serve = into.serve();
    assert.deepEqual(sizes, [bytes.length + 16]);
    let returned = false;
    into.close(()=>{ returned = true; });
    await Promise.all([serve, held]);
    assert.ok(used() > before, 'a pending call still reads the gathered bytes');
    assert.equal(returned, false);
    into.resume();
    assert.equal(returned, true);
    assert.equal(used(), before);
    out.close();
    for (const at of places)
    {
        run.give(at);
    }
    run.close();
});

test('loss of a reader while waiting aborts the partial record', async()=>{
    const run = await createMemory({ memory: { hot: 4 << 20 } });
    const memory = placeRings(run, { calls: 128, replies: 64 }).calls;
    const identity = run.identities.join();
    openRingIn(memory, NONE, { ...run, identity });
    let lost = false;
    const out = openRingOut(memory, { identity: run.identity, whileFull: ()=>{
        if (!lost)
        {
            lost = true;
            run.identities.gone(identity.id);
        }
    } });
    assert.throws(()=>out.put(KIND.BATCH, bytesOf(512, 2), 0), /closed/);
    assert.ok(lost);
    assert.ok(out.closed());
    const into = openRingIn(memory, ()=>assert.fail('delivered a partial batch'), run);
    assert.equal(into.drain(), 0);
    into.close();
    run.close();
});
