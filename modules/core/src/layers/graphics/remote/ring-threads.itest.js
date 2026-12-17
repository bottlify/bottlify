/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A root's two rings between real threads: the writer of calls waiting for room while the
 * played side waits for room in the ring back, and a played side that ends while the
 * writer waits. Each test has a deadline: a hang is a failure, not a test that never ends.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createMemory } from '@bottlify/cellar';
import { placeRings } from './ring.js';
import { attachGraphicsWorker } from './connect.js';

const RING = new URL('./ring.js', import.meta.url).href;
const CELLAR = import.meta.resolve('@bottlify/cellar');

/** How long a test waits for its threads before it fails. */
const DEADLINE_MS = 8000;

/**
 * The first message `worker` posts that `wanted` accepts, or a failure once `DEADLINE_MS`
 * passed or the worker failed.
 *
 * @param {Worker} worker @param {(data: any) => boolean} [wanted]
 */
const heard = (worker, wanted = ()=>true)=>new Promise((resolve, reject)=>{
    const timer = setTimeout(()=>reject(new Error(`no answer in ${DEADLINE_MS} ms: hung`)),
        DEADLINE_MS);
    /** @param {any} data */
    const take = data=>{
        if (wanted(data))
        {
            clearTimeout(timer);
            worker.off('message', take);
            resolve(data);
        }
    };
    worker.on('message', take);
    worker.once('error', e=>{
        clearTimeout(timer);
        reject(e);
    });
});

/**
 * The program's thread: `count` batches of `bytes` into the ring of calls, reading what
 * comes back while it waits for room (`whileFull`), then every answer. Every sleep of the
 * thread is counted that has a time of its own: a wait woken by its event has none (a wait
 * of 0, Cellar asking whether the thread may block, does not sleep).
 */
const WRITER = `
    const { workerData, parentPort } = require('node:worker_threads');
    import(workerData.ring).then(async({ KIND, openRingIn, openRingOut, ringsAt })=>{
        const run = workerData.cellar && (await import(workerData.cellar)).openMemory(
            workerData.memory);
        const rings = ringsAt(workerData.memory, workerData.places);
        let answers = 0;
        let said = false;
        const back = openRingIn(rings.replies, ()=>{
            answers++;
        }, run);
        const out = openRingOut(rings.calls, { identity: run?.identity, whileFull: ()=>{
            if (!said)
            {
                said = true;
                parentPort.postMessage({ type: 'waiting' });
            }
            back.drain();
        } });
        const timed = [];
        const wait = Atomics.wait;
        Atomics.wait = (...args)=>{
            if (args[3] > 0 && args[3] !== Infinity)
            {
                timed.push(args[3]);
            }
            return wait.apply(Atomics, args);
        };
        const batch = new Uint8Array(workerData.bytes).fill(7);
        try
        {
            for (let n = 0; n < workerData.count; n++)
            {
                out.put(KIND.BATCH, batch, n);
            }
            while (answers < workerData.answers)
            {
                const seen = back.seen();
                if (back.drain() === 0)
                {
                    back.wait(seen, Infinity);
                }
            }
            parentPort.postMessage({ type: 'done', answers, timed,
                waited: out.figures().waited });
        }
        catch (e)
        {
            parentPort.postMessage({ type: 'thrown', message: String(e?.message ?? e) });
        }
        finally
        {
            Atomics.wait = wait;
        }
    });`;

/**
 * The played side: answers each batch with three records of `reply` bytes on the ring back,
 * more than it holds at once, waiting for room there with nothing served - it reads no
 * more calls meanwhile - after `playMs` of playing it, so the writer's waits for room are
 * sleeps, not spins.
 */
const PLAYED = `
    const { workerData, parentPort } = require('node:worker_threads');
    import(workerData.ring).then(({ KIND, openRingIn, openRingOut, ringsAt })=>{
        const rings = ringsAt(workerData.memory, workerData.places);
        const say = openRingOut(rings.replies);
        const reply = new Uint8Array(workerData.reply).fill(9);
        const playing = new Int32Array(new SharedArrayBuffer(4));
        let played = 0;
        const into = openRingIn(rings.calls, ()=>{
            Atomics.wait(playing, 0, 0, workerData.playMs);
            for (let n = 0; n < 3; n++)
            {
                say.put(KIND.VALUE, reply, 0);
            }
            played++;
        });
        while (played < workerData.count)
        {
            const seen = into.seen();
            if (into.drain() === 0)
            {
                into.wait(seen, Infinity);
            }
        }
        parentPort.postMessage({ type: 'done', played, waited: say.figures().waited });
    });`;

test('the program\'s thread waiting for room in its ring of calls reads the ring back meanwhile,'
    + ' woken by its records: a played side waiting for room there goes on, and nothing sleeps'
    + ' on a timer', { timeout: 30_000 }, async()=>{
    const run = await createMemory({ memory: { hot: 4 << 20 } });
    const { places } = placeRings(run, { calls: 16 << 10, replies: 16 << 10 });
    const shared = { ring: RING, memory: run.memory, places, count: 64 };
    const played = new Worker(PLAYED, { eval: true, workerData: { ...shared, reply: 7000,
        playMs: 3 } });
    const writer = new Worker(WRITER, { eval: true, workerData: { ...shared, bytes: 4096,
        answers: 192 } });
    try
    {
        const [wrote, answered] = await Promise.all([
            heard(writer, data=>data.type === 'done' || data.type === 'thrown'),
            heard(played, data=>data.type === 'done')]);
        assert.equal(wrote.type, 'done', wrote.message);
        assert.equal(wrote.answers, 192, 'every answer read');
        assert.equal(answered.played, 64, 'every batch played');
        assert.ok(wrote.waited > 0, 'the writer waited for room in the ring of calls');
        assert.ok(answered.waited > 0, 'the played side waited for room in the ring back');
        assert.deepEqual(wrote.timed, [], 'a live reader has no room deadline');
    }
    finally
    {
        await Promise.all([writer.terminate(), played.terminate()]);
    }
});

// The worker opens the real reader end. Cellar publishes its identity
// there so the writer can observe its death without a second registry.
const JOINED = `
    const { workerData, parentPort } = require('node:worker_threads');
    import(workerData.cellar).then(async({ joined, openRing })=>{
        const here = await joined({ handlers: {} });
        const { ringsAt } = await import(workerData.ring);
        const rings = ringsAt(here.memory, workerData.places);
        openRing(rings.calls, { side: 'reader', identity: here.identity });
        openRing(rings.replies, { side: 'writer', identity: here.identity });
        parentPort.postMessage({ type: 'opened' });
        setInterval(()=>{}, 1000);
    });`;

test('a graphics worker that ends while the program\'s thread waits for room in its ring of calls'
    + ' has its rings closed by the run, and the wait ends with the played side gone',
{ timeout: 30_000 }, async()=>{
    const run = await createMemory({ memory: { hot: 4 << 20 } });
    const { places } = placeRings(run, { calls: 16 << 10, replies: 16 << 10 });
    const graphics = new Worker(JOINED, { eval: true,
        workerData: { cellar: CELLAR, ring: RING, places } });
    /** @type {Worker | null} */
    let writer = null;
    try
    {
        const opened = heard(graphics, data=>data.type === 'opened');
        await attachGraphicsWorker(run, graphics);
        await opened;
        writer = new Worker(WRITER, { eval: true, workerData: { cellar: CELLAR, ring: RING,
            memory: run.memory, places, count: 64, bytes: 4096, answers: 64 } });
        await heard(writer, data=>data.type === 'waiting');
        const ended = heard(writer, data=>data.type === 'done' || data.type === 'thrown');
        await graphics.terminate();
        const { type, message } = await ended;
        assert.equal(type, 'thrown', 'the writer did not go on as though it was read');
        assert.match(message, /ring to the played side is closed/);
    }
    finally
    {
        await Promise.all([writer?.terminate(), graphics.terminate()]);
        await run.close();
    }
});
