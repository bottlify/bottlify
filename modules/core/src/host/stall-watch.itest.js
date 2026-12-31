/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A run whose frames stop has who stands on what said: a wake is lost on each kind of thread in
 * turn, real threads over one memory, and the line names that thread, the word and that it had
 * moved unheard.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createMemory, createRingMemory, ringBytes } from '@bottlify/cellar';
import { SLOT, openSleeps, placeSleeps, watchSleeps } from '../system/sleeps.js';
import { UNCOUNTED_MS, watchStalls } from './stall-watch.js';

const THREADS = /** @type {const} */ (['engine', 'executor', 'graphics', 'keeper']);
const THREAD = new URL('./stall-watch.worker.fixture.js', import.meta.url);

test('a wake lost on each thread in turn is told by the thread, the word and that it moved', {
    timeout: 60_000 }, async()=>{
    const run = await createMemory({ memory: { hot: 8 << 20 } });
    const at = placeSleeps(run);
    /** @type {any} */ const memory = run.memory;
    const place = run.place(1024, { name: 'turns' }) / 4;
    const ints = new Int32Array(memory.buffer);
    const [shown, over, lose] = [place + 200, place + 201, place + 202];
    // Named in the table by a thread that made it, as the engine names its own.
    const { wait, waitAsync } = /** @type {any} */ (Atomics);
    watchSleeps(run, at, 'process', 9);
    Object.assign(Atomics, { wait, ...waitAsync ? { waitAsync } : {} });
    const bell = run.place(1024, { name: 'bells' }) / 4;
    const workers = THREADS.map((role, n)=>new Worker(THREAD, { workerData: { memory, at, role,
        n, of: THREADS.length, bell, shown, over, lose } }));
    const failed = Promise.race(workers.map(worker=>new Promise((_, reject)=>
        worker.once('error', reject))));
    /** @type {string[]} */
    const lines = [];
    const end = watchStalls({ memory, at, shown: ()=>Atomics.load(ints, shown),
        say: line=>lines.push(line) });
    const until = async(/** @type {() => boolean} */ ready)=>{
        while (!ready())
        {
            await Promise.race([failed, new Promise(done=>setTimeout(done, 20))]);
        }
    };
    try
    {
        Atomics.add(ints, bell, 1);
        Atomics.notify(ints, bell);
        for (const [n, role] of THREADS.entries())
        {
            const from = Atomics.load(ints, shown);
            await until(()=>Atomics.load(ints, shown) > from + 120);
            assert.deepEqual(lines, [], 'nothing said while frames come');
            // Whoever wakes this thread forgets to.
            Atomics.store(ints, lose, (n + THREADS.length - 1) % THREADS.length + 1);
            await until(()=>lines.length === 2);
            const [first, second] = /** @type {string[]} */ (lines.splice(0));
            const name = role === 'executor' ? 'executor 1' : role;
            const said = first.split(': ').slice(1).join(': ').split('; ');
            const own = said.find(one=>one.startsWith(`${name} asleep`));
            assert.match(first, /^no new frame for 3\d\d ms, the last shown \d+/);
            assert.ok(own, first);
            assert.match(own, new RegExp(`on word ${n * 16} of bells 1 .*which moved from \\d+`
                + ' to \\d+, unheard, at most 1000 ms'), first);
            assert.equal(said.filter(one=>one.includes('unheard')).length, 1, first);
            assert.match(second, new RegExp(`^frames go on after \\d{3,4} ms: ${name} woke .* ms`
                + ` asleep on word ${n * 16} of bells 1 .*\\(timed-out\\)`), second);
        }
    }
    finally
    {
        end();
        Atomics.store(ints, over, 1);
        await Promise.all(workers.map(worker=>worker.terminate()));
        await run.close();
    }
});

test('a watch given no frame to count says that it measures nothing, and when it does again',
    async()=>{
        const run = await createMemory({ memory: { hot: 8 << 20 } });
        const at = placeSleeps(run);
        let [time, frames] = [0, 0];
        /** @type {() => void} */
        let look = ()=>{};
        /** @type {string[]} */
        const lines = [];
        watchStalls({ memory: /** @type {any} */ (run.memory), at, shown: ()=>frames,
            say: line=>lines.push(line), now: ()=>time, every: given=>{
                look = given;
                return ()=>{};
            } });
        const pass = (/** @type {number} */ ms, shows = false)=>{
            for (const end = time + ms; time < end;)
            {
                time += 20;
                frames += shows ? 1 : 0;
                look();
            }
        };
        pass(UNCOUNTED_MS - 100);
        assert.deepEqual(lines, []);
        pass(40_000);
        assert.equal(lines.length, 1, 'once');
        assert.match(lines.splice(0)[0], /^not measured: no frame counted in 20 s/);
        pass(1000, true);
        assert.match(lines.splice(0)[0], /^frames are counted from here on/);
        pass(400);
        assert.match(lines.splice(0)[0], /^no new frame for 300 ms/);
        await run.close();
    });

test('a thread asleep on another memory\'s word is told so, and a watch that fails says so once',
    async()=>{
        const run = await createMemory({ memory: { hot: 8 << 20 } });
        const at = placeSleeps(run);
        /** @type {any} */ const memory = run.memory;
        const { place, attach } = run;
        const { wait, waitAsync } = /** @type {any} */ (Atomics);
        watchSleeps(run, at, 'engine');
        const words = new Int32Array(memory.buffer, at);
        // The engine's slot, as one asleep past the end of this memory leaves it.
        words.set([memory.buffer.byteLength / 4 + 1000, 5], 1 + SLOT.PLACE);
        Object.assign(Atomics, { wait, waitAsync });
        Object.assign(run, { place, attach });
        let [time, frames, fails] = [0, 0, false];
        /** @type {() => void} */
        let look = ()=>{};
        /** @type {string[]} */
        const lines = [];
        watchStalls({ memory, at, say: line=>lines.push(line), now: ()=>time, every: given=>{
            look = given;
            return ()=>{};
        }, shown: ()=>{
            assert.ok(!fails, 'planted');
            return frames;
        } });
        const pass = (/** @type {number} */ looks, /** @type {number} */ shown)=>{
            for (let n = 0; n < looks; n++)
            {
                time += 20;
                frames += shown;
                look();
            }
        };
        pass(50, 1);
        pass(20, 0);
        assert.equal(lines.length, 1);
        assert.match(lines[0], /engine asleep .* which is not in this run's memory/);
        fails = true;
        pass(20, 0);
        assert.equal(lines.length, 2);
        assert.match(lines[1], /^not measured from here on: the watch failed, .*planted/s);
        await run.close();
    });

test('ring scans reuse a live view and reach new words after growth', ()=>{
    const memory = new WebAssembly.Memory({ shared: true, initial: 1, maximum: 3 });
    const read = Object.getOwnPropertyDescriptor(WebAssembly.Memory.prototype, 'buffer')?.get;
    assert.ok(read);
    let asks = 0;
    Object.defineProperty(memory, 'buffer', { get(){
        asks++;
        return read.call(memory);
    } });
    const table = openSleeps(memory, 0);
    const ints = new Int32Array(memory.buffer);
    const before = asks;
    for (let k = 0; k < ints.length; k += 2)
    {
        assert.equal(table.wordNow(k), 0);
    }
    assert.equal(asks, before);
    assert.equal(table.wordNow(ints.length), null);
    memory.grow(1);
    const more = new Int32Array(memory.buffer);
    Atomics.store(more, ints.length, 73);
    assert.equal(table.wordNow(ints.length), 73);
    Atomics.store(ints, 24, 49);
    assert.equal(table.wordNow(24), 49);
    assert.equal(table.wordNow(more.length), null);
});

test('a stall reports adjacent link rings without interpreting guest bytes as headers', ()=>{
    const memory = new WebAssembly.Memory({ shared: true, initial: 4, maximum: 4 });
    const ints = new Int32Array(memory.buffer);
    const capacity = 65536;
    const step = ringBytes({ capacity });
    const at = 65536;
    const run = { memory, place: ()=>at, attach: ()=>{} };
    const { wait, waitAsync } = /** @type {any} */ (Atomics);
    try
    {
        watchSleeps(run, 0, 'engine');
        /** @type {any} */ (run).place(step * 2, { name: 'link' });
    }
    finally
    {
        Object.assign(Atomics, { wait, waitAsync });
    }
    for (const start of [at, at + step])
    {
        createRingMemory({ capacity, memory, at: start });
    }
    // A plausible but unrelated header inside the first payload.
    ints.copyWithin(at / 4 + 128, at / 4, at / 4 + 48);
    let time = 0;
    let frames = 0;
    let look = ()=>{};
    /** @type {string[]} */
    const lines = [];
    watchStalls({ memory, at: 0, now: ()=>time, shown: ()=>frames, say: line=>lines.push(line),
        every: given=>{
            look = given;
            return ()=>{};
        } });
    for (; time < 800;)
    {
        time += 25;
        if (time <= 300)
        {
            frames++;
        }
        look();
    }
    assert.equal(lines.length, 1);
    assert.match(lines[0], /Rings: link 1\+16432: 0 bytes unread, link 1\+0: 0 bytes unread$/);
});
