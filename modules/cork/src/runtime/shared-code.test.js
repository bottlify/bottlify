/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CODE_WRITE_SLOTS, SHARED_CODE_BYTES, SharedSwitch, createSharedCode }
    from './shared-code.js';
import { PAGE } from './layout.js';
import { createMemory } from '@bottlify/cellar';

/** A shared memory with room for the record at its start. */
const memory = ()=>new WebAssembly.Memory({ initial: Math.ceil(SHARED_CODE_BYTES / PAGE),
    maximum: Math.ceil(SHARED_CODE_BYTES / PAGE), shared: true });

/** The run's memory, whose identities the executors' threads are. */
const run = await createMemory({ memory: { hot: 4 << 20 } });

/**
 * Executor `index`'s view of the record at the start of `m`, as its own thread.
 *
 * @param {WebAssembly.Memory} m @param {number} index
 */
const executor = (m, index)=>createSharedCode(m, 0, index, run.identities.join());

test('a page stays held while any executor holds code on it', ()=>{
    const m = memory();
    const [a, b] = [0, 1].map(index=>executor(m, index));
    a.hold(7);
    b.hold(7);
    assert.equal(a.release(7), true, 'b still holds it');
    assert.equal(b.release(7), false, 'nobody does');
    a.hold(9);
    assert.equal(a.release(9), false);
});

test('each executor reads the stores into code the others met, in order, and not its own', ()=>{
    const m = memory();
    const [a, b, c] = [0, 1, 2].map(index=>executor(m, index));
    a.publish(0x1000, 4);
    b.publish(0x2000, 8);
    a.publish(0x3000, 1);
    /** @param {ReturnType<typeof createSharedCode>} who */
    const read = who=>{
        /** @type {number[][]} */
        const seen = [];
        who.take((address, size)=>seen.push([address, size]));
        return seen;
    };
    assert.deepEqual(read(c), [[0x1000, 4], [0x2000, 8], [0x3000, 1]]);
    assert.deepEqual(read(b), [[0x1000, 4], [0x3000, 1]]);
    assert.deepEqual(read(a), [[0x2000, 8]]);
    assert.deepEqual(read(a), [], 'nothing new');
    // One that joins later reads only what was written after it.
    const d = executor(m, 3);
    b.publish(0x4000, 2);
    assert.deepEqual(read(d), [[0x4000, 2]]);
});

test('a reader the ring lapped is told everything went', ()=>{
    const m = memory();
    const [a, b] = [0, 1].map(index=>executor(m, index));
    for (let i = 0; i <= CODE_WRITE_SLOTS; i++)
    {
        a.publish(i * 16, 1);
    }
    /** @type {number[][]} */
    const seen = [];
    b.take((address, size)=>seen.push([address, size >>> 0]));
    assert.deepEqual(seen, [[0, 0xffffffff]]);
    a.publish(0x5000, 4);
    seen.length = 0;
    b.take((address, size)=>seen.push([address, size]));
    assert.deepEqual(seen, [[0x5000, 4]], 'and goes on from there');
});

test('stack pages one executor is told of, and switches one flips, every executor reads', ()=>{
    const m = memory();
    const [a, b] = [0, 1].map(index=>executor(m, index));
    a.noteStack(0x50, 0x5f);
    a.noteStack(0xfffff, 0xfffff);
    assert.equal(b.onStack(0x50), true);
    assert.equal(b.onStack(0x5f), true);
    assert.equal(b.onStack(0x60), false);
    assert.equal(b.onStack(0x4f), false);
    assert.equal(b.onStack(0xfffff), true, 'the last page');
    assert.equal(b.switches(), 0);
    b.raise(SharedSwitch.READS_CHECKED);
    a.raise(SharedSwitch.STACKS_TESTED);
    assert.equal(a.switches(), SharedSwitch.READS_CHECKED | SharedSwitch.STACKS_TESTED);
    // The ring is untouched by either.
    a.publish(0x1000, 4);
    /** @type {number[][]} */
    const seen = [];
    b.take((address, size)=>seen.push([address, size]));
    assert.deepEqual(seen, [[0x1000, 4]]);
});

test('a store past 4 GiB reaches the other executors whole', ()=>{
    const m = memory();
    const [a, b] = [0, 1].map(index=>executor(m, index));
    a.publish(2 ** 33 + 0x1230, 8);
    /** @type {number[][]} */
    const seen = [];
    b.take((address, size)=>seen.push([address, size]));
    assert.deepEqual(seen, [[2 ** 33 + 0x1230, 8]]);
});

test('an executor\'s second runtime over the record opens it: nothing another executor wrote is'
    + ' dropped', ()=>{
    // A process's executor with a low block runs two runtimes over one record; the second made
    // the journal again, and the first lost a store another executor had published.
    const m = memory();
    const image = executor(m, 0);
    const other = executor(m, 1);
    other.publish(0x1000, 4);
    const low = createSharedCode(m, 0, 0, run.identity);
    other.publish(0x2000, 4);
    /** @param {ReturnType<typeof createSharedCode>} who */
    const read = who=>{
        /** @type {number[][]} */
        const seen = [];
        who.take((address, size)=>seen.push([address, size]));
        return seen;
    };
    assert.deepEqual(read(image), [[0x1000, 4], [0x2000, 4]]);
    assert.deepEqual(read(low), [[0x2000, 4]], 'the low runtime reads from its own start');
});
