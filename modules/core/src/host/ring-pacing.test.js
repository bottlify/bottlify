/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createLinkMemory, openLink } from '@bottlify/cellar';
import { linkSide } from '../system/run-link.js';
import { ringPacing } from './ring-pacing.js';

/**
 * The engine's end of a page's link (`page-link.js`) paced over, what the page
 * tells kept in `received`; `page` its other end, opened on this thread.
 *
 * @param {any[]} received
 */
function pacingOver(/** @type {any[]} */ received, deps = {}){
    const memory = createLinkMemory({ capacity: 4096 });
    const side = linkSide({ lost: detail=>assert.fail(detail), handlers: { engine: {
        input: (/** @type {any} */ event)=>received.push({ type: 'input', event }),
        visibility: (/** @type {boolean} */ hidden)=>received.push({ type: 'visibility', hidden }),
    } } });
    const engine = side.open(openLink(memory.a, side.handlers));
    /** @type {import('@bottlify/cellar').Link | null} */
    let page = null;
    let macrotasks = 0;
    const pacing = ringPacing({
        inbound: engine,
        macrotask: ()=>{
            macrotasks++;
            return new Promise(resolve=>setImmediate(resolve));
        },
        now: ()=>performance.now(),
        intervalMs: 4,
        ...deps,
    });
    return { memory, engine, pacing, macrotasks: ()=>macrotasks,
        page: ()=>(page ??= openLink(memory.b, {})) };
}

const idle = { timer: true, sleep: true, deadlineMs: null, wakes: [] };

test('an idle engine sleeps on the doorbell and a write from another thread wakes it at once',
    { timeout: 20000 }, async()=>{
        /** @type {any[]} */
        const received = [];
        // The sleeps begun, counted where the writer reads them: it writes once
        // the engine is on its second, whatever the machine's load, and the
        // doorbell's count read before that sleep ends it however the two
        // threads' steps fall.
        const asleep = new Int32Array(new SharedArrayBuffer(4));
        const { memory, pacing, macrotasks } = pacingOver(received, {
            /** @param {any} link @param {number} timeoutMs */
            sleep: (link, timeoutMs)=>{
                Atomics.add(asleep, 0, 1);
                Atomics.notify(asleep, 0);
                return link.idle(timeoutMs);
            },
        });
        const writer = new Worker(`
            const { workerData } = require('node:worker_threads');
            import(workerData.cellar).then(({ openLink })=>{
                const link = openLink(workerData.end, {});
                while (Atomics.load(workerData.asleep, 0) < 2)
                {
                    Atomics.wait(workerData.asleep, 0, Atomics.load(workerData.asleep, 0), 1000);
                }
                link.call('engine', 'input', [{ kind: 'key', code: 'KeyQ' }]).catch(()=>{});
            });`, { eval: true, workerData: {
            cellar: import.meta.resolve('@bottlify/cellar'), end: memory.b, asleep } });
        while (received.length === 0)
        {
            await pacing.wait(idle);
        }
        assert.deepEqual(received, [{ type: 'input', event: { kind: 'key', code: 'KeyQ' } }]);
        // What says the doorbell woke it rather than the sleep's own bound
        // (IDLE_SLEEP_MS): the wait that saw the record ended before its time.
        // A clock would say the same only on a machine that is not busy.
        assert.ok(pacing.counts().woken >= 1, JSON.stringify(pacing.counts()));
        assert.ok(pacing.counts().slept > 1, 'it slept, on its bound, until the write');
        assert.equal(macrotasks(), 0, 'the event loop was not asked for anything');
        await writer.terminate();
    });

test('a timed sleep that ends a timer\'s grain late is learned, and the wait still ends at the'
    + ' deadline: the rest of it spun', ()=>{
    // Windows' timer: a blocking wait of 1 ms slept 8-15 ms, up to 29. A
    // process in a worker of its own whose program sleeps a millisecond at a
    // time fired its timers and its sound events that late, and the sound
    // thread fed a 20 ms buffer too late to keep it full.
    let clock = 0;
    /** @type {number[]} */
    const asked = [];
    const { pacing } = pacingOver([], {
        now: ()=>(clock += 0.05),
        /** @param {any} _link @param {number} timeoutMs */
        sleep: (_link, timeoutMs)=>{
            asked.push(timeoutMs);
            clock += timeoutMs + 12;
            return 'timed-out';
        },
    });
    /** @param {number} deadlineMs */
    const onClock = deadlineMs=>{
        const from = clock;
        pacing.wait({ ...idle, deadlineMs });
        return clock - from;
    };
    assert.ok(onClock(1) > 12, 'the first sleep finds the grain');
    assert.ok(onClock(2) <= 2.2, 'a deadline inside the grain is spun to');
    assert.deepEqual(asked, [1], 'with no sleep');
    assert.ok(onClock(40) <= 40.2, 'a longer one sleeps short of the deadline by the grain');
    assert.ok(asked[1] < 30, `asked ${asked[1]} ms`);
    assert.equal(pacing.counts().woken, 0);
});

test('the final spin pumps only when the bell changed, including during the first pump', t=>{
    let clock = 0;
    /** @type {any[]} */
    const received = [];
    const { engine, page, pacing } = pacingOver(received, {
        now: ()=>(clock += 0.05),
        sleep: ()=>{
            clock += 8;
            return 'timed-out';
        },
    });
    const short = { ...idle, deadlineMs: 2 };
    pacing.wait(short);
    const pump = engine.pump;
    const calls = t.mock.method(engine, 'pump');
    pacing.wait(short);
    assert.equal(calls.mock.callCount(), 1, 'one initial pump, no work during a quiet spin');
    calls.mock.mockImplementationOnce(()=>{
        const taken = pump();
        page().tell('engine', 'visibility', [true]);
        return taken;
    });
    pacing.wait(short);
    assert.deepEqual(received, [{ type: 'visibility', hidden: true }]);
    assert.equal(calls.mock.callCount(), 3, 'one initial pump and one after the ring');
    assert.equal(pacing.counts().woken, 1);
    engine.close();
    page().close();
    const seen = t.mock.method(engine.bell, 'seen');
    pacing.wait(short);
    assert.equal(seen.mock.callCount(), 0, 'a retired link no longer owns its bell');
});

test('a closed link yields to the event loop even with more than one machine', async t=>{
    const { engine, pacing, macrotasks } = pacingOver([]);
    engine.close();
    const pump = t.mock.method(engine, 'pump');
    const wait = t.mock.method(engine, 'idleAsync');
    await pacing.wait(idle);
    pacing.machines?.(2);
    await pacing.wait(idle);
    assert.equal(macrotasks(), 2);
    assert.equal(pump.mock.callCount(), 0);
    assert.equal(wait.mock.callCount(), 0);
});

test('a post during the final spin wakes the thread and the next yield still hears it', async()=>{
    const posted = { buffer: new SharedArrayBuffer(4), index: 0 };
    const words = new Int32Array(posted.buffer);
    let clock = 0;
    /** @type {(() => void) | null} */
    let send = null;
    const { engine, pacing, macrotasks } = pacingOver([], { posted, now: ()=>{
        clock += 0.05;
        send?.();
        return clock;
    }, sleep: ()=>{
        clock += 8;
        return 'timed-out';
    } });
    const short = { ...idle, deadlineMs: 2 };
    pacing.wait(short);
    send = ()=>{
        send = null;
        Atomics.add(words, 0, 1);
        engine.bell.ring();
    };
    pacing.wait(short);
    assert.equal(pacing.counts().woken, 1);
    await pacing.yield({ suspended: 0, fetching: 0, idlers: 0, spun: 0 });
    assert.equal(macrotasks(), 1);
    assert.equal(pacing.counts().heard, 1);
    engine.close();
});

test('a post after the initial check but before idle is heard without blocking', async()=>{
    const posted = { buffer: new SharedArrayBuffer(4), index: 0 };
    const words = new Int32Array(posted.buffer);
    let post = false;
    const { engine, pacing, macrotasks } = pacingOver([], { posted, now: ()=>{
        if (post)
        {
            post = false;
            Atomics.add(words, 0, 1);
            engine.bell.ring();
        }
        return performance.now();
    } });
    post = true;
    await pacing.wait({ ...idle, deadlineMs: 5 });
    assert.equal(pacing.counts().woken, 1);
    await pacing.yield({ suspended: 0, fetching: 0, idlers: 0, spun: 0 });
    assert.equal(macrotasks(), 1);
    engine.close();
});

test('a sleep ends at the guest\'s own deadline, and a message already written is read rather than'
    + ' slept through', ()=>{
    /** @type {any[]} */
    const received = [];
    const { page, pacing } = pacingOver(received);
    const started = performance.now();
    pacing.wait({ ...idle, deadlineMs: 15 });
    const slept = performance.now() - started;
    assert.ok(slept >= 14, `${slept.toFixed(1)} ms: to the deadline, not short of it`);
    assert.equal(pacing.counts().woken, 0, 'the deadline ended it: nothing rang');
    page().call('engine', 'visibility', [true]).catch(()=>{});
    pacing.wait({ ...idle, deadlineMs: 1000 });
    assert.equal(pacing.counts().slept, 1, 'the record was there: no sleep');
    assert.deepEqual(received, [{ type: 'visibility', hidden: true }]);
});

test('with a host answer outstanding the wait stays on the event loop and ends with it',
    { timeout: 5000 }, async t=>{
        // The deadline's timer on a clock of the test's, never moved: what ends
        // the wait can only be the answer.
        t.mock.timers.enable({ apis: ['setTimeout'] });
        /** @type {any[]} */
        const received = [];
        /** @type {any[]} */
        const blocked = [];
        const { pacing } = pacingOver(received, { sleep: (/** @type {any[]} */ ...args)=>{
            blocked.push(args);
            return 'timed-out';
        } });
        /** @type {() => void} */
        let answer = ()=>{};
        /** @type {Promise<void>} */
        const answered = new Promise(resolve=>{
            answer = ()=>resolve();
        });
        let ended = false;
        const waiting = pacing.wait({ ...idle, deadlineMs: 5000, wakes: [answered] }).then(()=>{
            ended = true;
        });
        await new Promise(resolve=>setImmediate(resolve));
        assert.equal(ended, false, 'waiting on the event loop');
        answer();
        await new Promise(resolve=>setImmediate(resolve));
        assert.equal(ended, true, 'the answer ended it, not the deadline');
        await waiting;
        assert.deepEqual(blocked, [], 'the thread was never blocked while the event loop owed it');
    });

test('a range still in flight across idle waits has just one listener', async t=>{
    const { pacing } = pacingOver([]);
    const slow = new Promise(()=>{});
    const subscriptions = t.mock.method(slow, 'then');
    for (let turn = 0; turn < 32; turn++)
    {
        await pacing.wait({ ...idle, wakes: [slow, Promise.resolve()] });
    }
    assert.equal(subscriptions.mock.callCount(), 1);
});

test('a thread still running gives the event loop a turn when the interval is up, and only then',
    async()=>{
        /** @type {any[]} */
        const received = [];
        let clock = 0;
        const { pacing, macrotasks } = pacingOver(received, { now: ()=>clock });
        const quiet = { suspended: 0, fetching: 0, idlers: 0, spun: 0 };
        assert.equal(pacing.yield(quiet), null);
        clock = 3;
        assert.equal(pacing.yield(quiet), null);
        clock = 5;
        await pacing.yield(quiet);
        pacing.resumed?.();
        assert.equal(macrotasks(), 1);
        assert.equal(pacing.yield({ ...quiet, fetching: 1 }), null,
            'a fetch in flight waits a millisecond while the thread still runs');
        clock = 6;
        await pacing.yield({ ...quiet, fetching: 1 });
        assert.equal(macrotasks(), 2, 'and is then answered on the event loop');
    });

test('with another machine on the thread an idle wait never blocks it: the other goes on',
    { timeout: 5000 }, async()=>{
        /** @type {any[]} */
        const received = [];
        /** @type {any[]} */
        const blocked = [];
        const { pacing } = pacingOver(received, { sleep: (/** @type {any[]} */ ...args)=>{
            blocked.push(args);
            return 'timed-out';
        } });
        pacing.machines?.(2);
        let other = 0;
        const beside = setInterval(()=>other++, 1);
        await pacing.wait({ ...idle, deadlineMs: 20 });
        clearInterval(beside);
        assert.deepEqual(blocked, [], 'the thread was never blocked');
        assert.ok(other > 0, 'the machine beside it had turns while it waited');
        pacing.machines?.(1);
        pacing.wait({ ...idle, deadlineMs: 1 });
        assert.equal(blocked.length, 1, 'alone again, it sleeps on the doorbell');
    });

test('a message posted to the thread is heard by its count: the yield is now, not when the'
    + ' interval is up, and an idle wait goes to the event loop rather than sleeping', async()=>{
    /** @type {any[]} */
    const received = [];
    /** @type {any[]} */
    const blocked = [];
    let clock = 0;
    const posted = { buffer: new SharedArrayBuffer(4), index: 0 };
    const { pacing, macrotasks } = pacingOver(received, { now: ()=>clock, posted,
        sleep: (/** @type {any[]} */ ...args)=>{
            blocked.push(args);
            return 'timed-out';
        } });
    const quiet = { suspended: 0, fetching: 0, idlers: 0, spun: 0 };
    assert.equal(pacing.yield(quiet), null, 'nothing posted, the interval not up');
    Atomics.add(new Int32Array(posted.buffer), 0, 1);
    await pacing.yield(quiet);
    assert.equal(macrotasks(), 1, 'a batch posted: the event loop has it now');
    assert.equal(pacing.yield(quiet), null, 'heard once');
    Atomics.add(new Int32Array(posted.buffer), 0, 1);
    await pacing.wait(idle);
    assert.equal(macrotasks(), 2);
    assert.deepEqual(blocked, [], 'not slept through');
    assert.equal(pacing.counts().heard, 2);
});

test('a wait on the event loop ends at the deadline by the doorbell wait\'s own timeout, with'
    + ' no timer beside it', { timeout: 5000 }, async()=>{
    // A setTimeout nested in the loop's turns is clamped to 4 ms and more:
    // a guest timer due in one woke two to five late a third of the time.
    /** @type {any[]} */
    const received = [];
    const { pacing } = pacingOver(received);
    pacing.machines?.(2);
    const timeouts = globalThis.setTimeout;
    let timers = 0;
    globalThis.setTimeout = /** @type {any} */ ((/** @type {any[]} */ ...args)=>{
        timers++;
        return /** @type {any} */ (timeouts)(...args);
    });
    // Node does not count a pending Atomics.waitAsync as work, so with
    // nothing else on the loop the test would end before the wait did; the
    // interval only keeps the loop open, and ends nothing.
    const open = setInterval(()=>{}, 1000);
    try
    {
        const from = performance.now();
        await pacing.wait({ ...idle, deadlineMs: 3 });
        const waited = performance.now() - from;
        assert.equal(timers, 0, 'no setTimeout');
        assert.ok(waited >= 2.5, `the deadline ended it, not sooner: ${waited.toFixed(1)} ms`);
    }
    finally
    {
        clearInterval(open);
        globalThis.setTimeout = timeouts;
        pacing.machines?.(1);
    }
});

test('bell polling delivers the same bursts at the same ticks as pumping each spin', async t=>{
    let seed = 0xaff1;
    const next = ()=>(seed = Math.imul(seed, 1664525) + 1013904223 >>> 0);
    const turns = Array.from({ length: 128 }, ()=>({
        arrival: (next() >>> 16) % 13, size: 1 + (next() >>> 30),
    }));
    /** @param {boolean} reference */
    const replay = async reference=>{
        let tick = 0;
        let arrival = -1;
        let size = 0;
        /** @type {unknown[]} */
        const received = [];
        const now = ()=>{
            if (++tick === arrival)
            {
                for (let i = 0; i < size; i++)
                {
                    page().tell('engine', 'input', [i]);
                }
            }
            return tick;
        };
        const { engine, page, pacing } = pacingOver(received, { now, sleep: ()=>{
            tick += 32;
            return 'timed-out';
        } });
        t.after(()=>{
            engine.close();
            page().close();
        });
        const short = { ...idle, deadlineMs: 12 };
        await pacing.wait(short);
        const trace = [];
        for (const turn of turns)
        {
            tick = 0;
            arrival = turn.arrival;
            size = turn.size;
            if (reference)
            {
                engine.pump();
                const end = now() + short.deadlineMs;
                while (now() < end && !engine.pump())
                {
                    // The reference checks for input at every tick.
                }
                now();
            }
            else
            {
                await pacing.wait(short);
            }
            trace.push({ tick, messages: received.splice(0) });
        }
        return trace;
    };
    assert.deepEqual(await replay(false), await replay(true));
});
