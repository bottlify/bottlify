/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The bound on frames in flight, over a queue whose work finishes only when
 * the test says so: what a presenting call is told to wait on, and when that
 * wait ends.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesMadeIn } from '../../opengl/allocation-by-file.fixture.js';
import { createFakeDevice } from './checked-device.fixture.js';
import { DEFAULT_MAX_FRAME_LATENCY, createFrameLatency } from './latency.js';

/** Lets every settled promise's reactions run, and a few rounds of theirs. */
const drain = ()=>new Promise(resolve=>setImmediate(resolve));

/**
 * A queue that finishes work when told, and a frame that goes onto it at
 * each call -- the way a present's replay submits once it runs.
 */
function harness(limit = DEFAULT_MAX_FRAME_LATENCY){
    const gpu = createFakeDevice({ workDone: true });
    const latency = createFrameLatency({ queue: gpu.queue, limit, now: ()=>0 });
    return {
        gpu,
        latency,
        /** One frame submitted, then counted: what the presenting call is answered. */
        present(){
            gpu.queue.submit([]);
            return latency.queued();
        },
    };
}

/** @param {Promise<void> | null} held @returns {{ settled: boolean }} */
function watch(held){
    const state = { settled: false };
    held?.then(()=>{
        state.settled = true;
    });
    return state;
}

test('three frames in flight answer at once; the fourth waits for the oldest to finish',
    async()=>{
        const h = harness();
        assert.equal(h.present(), null);
        assert.equal(h.present(), null);
        assert.equal(h.present(), null);
        const fourth = h.present();
        assert.ok(fourth instanceof Promise, 'the fourth call is told to wait');
        const state = watch(fourth);
        await drain();
        assert.equal(state.settled, false, 'and waits while the device has done nothing');

        h.gpu.finish(1);
        await drain();
        assert.equal(state.settled, true, 'the oldest finishing lets it go');
        const fifth = watch(h.present());
        await drain();
        assert.equal(fifth.settled, false, 'three are in flight again, so the next one waits');
        h.gpu.finish(1);
        await drain();
        assert.equal(fifth.settled, true);
        h.gpu.finish();
        await drain();
        assert.equal(h.present(), null, 'and with the device caught up nothing waits');
    });

/**
 * The bound's rules over plain lists, for the two ways of telling it to be held against.
 * @param {number} limit @param {() => number} now
 */
function modelOf(limit, now){
    const said = { frames: 0, over: 0, peak: 0, held: 0, heldMs: 0, timed: 0, toQueueMs: 0,
        gpuMs: 0 };
    /** @type {Map<number, number>} */
    const recordedAt = new Map();
    /** @type {{ recorded: number, queued: number }[]} */
    const onQueue = [];
    /** @type {{ ticket: number, since: number, state: { settled: boolean } }[]} */
    const waiting = [];
    let lastDone = -Infinity;
    const over = ()=>{
        said.over++;
        while (waiting.length > 0 && said.over >= waiting[0].ticket - limit)
        {
            const [one] = waiting.splice(0, 1);
            one.state.settled = true;
            said.heldMs += now() - one.since;
        }
    };
    return {
        recorded(){
            recordedAt.set(++said.frames, now());
            said.peak = Math.max(said.peak, said.frames - said.over);
            const state = { settled: false };
            if (limit > 0 && said.frames - said.over > limit)
            {
                said.held++;
                waiting.push({ ticket: said.frames, since: now(), state });
            }
            return state;
        },
        /** @param {number} ticket */
        submitted: ticket=>void onQueue.push({ recorded: Number(recordedAt.get(ticket)),
            queued: now() }),
        dropped: over,
        /** @param {number} count */
        finish(count){
            for (const one of onQueue.splice(0, count))
            {
                said.timed++;
                said.toQueueMs += one.queued - one.recorded;
                said.gpuMs += now() - Math.max(one.queued, lastDone);
                lastDone = now();
                over();
            }
        },
        diagnostics: ()=>({ limit, counting: true, inFlight: said.frames - said.over,
            peak: said.peak, frames: said.frames, held: said.held, heldMs: said.heldMs,
            waiting: waiting.length, timed: said.timed, toQueueMs: said.toQueueMs,
            gpuMs: said.gpuMs }),
    };
}

for (const how of ['calls', 'promises'])
{
    test(`frames told by ${how} are counted, held and let go of by the bound's rules`, async()=>{
        for (let seed = 1; seed <= 60; seed++)
        {
            let state = seed;
            const next = (/** @type {number} */ below)=>{
                state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
                return (state >>> 8) % below;
            };
            let clock = 0;
            const now = ()=>clock;
            const limit = next(4);
            const model = modelOf(limit, now);
            const gpu = createFakeDevice({ workDone: true });
            const latency = createFrameLatency({ queue: gpu.queue, limit, now });
            const { frames } = latency;
            /** What is said of a frame recorded, by the way under test. */
            const record = ()=>{
                if (how === 'calls')
                {
                    const ticket = frames.recorded();
                    return { held: frames.held(), submit: ()=>frames.submitted(ticket),
                        drop: ()=>frames.dropped(ticket) };
                }
                /** @type {(value?: unknown) => void} */
                let submit = ()=>{};
                /** @type {(why?: Error) => void} */
                let drop = ()=>{};
                const replayed = new Promise((yes, no)=>{
                    submit = yes;
                    drop = no;
                });
                return { held: latency.queued(replayed), submit, drop };
            };
            /** @type {{ settled: boolean }[]} */
            const waits = [];
            /** @type {{ settled: boolean }[]} */
            const wanted = [];
            /** Those not on the queue yet. */
            const replays = /** @type {{ ticket: number, submit: () => void,
             *     drop: () => void }[]} */ ([]);
            for (let step = 0; step < 120; step++)
            {
                clock += next(5);
                // In every third a load first: more frames wait for their pipelines than usual.
                const what = step < 40 && seed % 3 === 0 ? 0 : next(10);
                if (what < 5)
                {
                    const { held, ...told } = record();
                    wanted.push(model.recorded());
                    waits.push(watch(held));
                    replays.push({ ticket: wanted.length, ...told });
                }
                else if (what < 9 && replays.length > 0)
                {
                    // Several devices draw on one queue: not always the oldest.
                    const [one] = replays.splice(next(3) === 0 ? next(replays.length) : 0, 1);
                    if (next(8) === 0)
                    {
                        one.drop();
                        model.dropped();
                    }
                    else
                    {
                        gpu.queue.submit([]);
                        one.submit();
                        model.submitted(one.ticket);
                    }
                    // Said again, as by a snapshot that fails after its frame: nothing.
                    next(4) || one.drop();
                }
                else
                {
                    const count = next(3);
                    gpu.finish(count);
                    model.finish(count);
                }
                await drain();
                assert.deepEqual(waits, wanted, `seed ${seed}, step ${step}`);
                assert.deepEqual(latency.diagnostics(), model.diagnostics(),
                    `seed ${seed}, step ${step}`);
            }
            assert.ok(waits.length > 30);
        }
    });
}

test('a frame told by calls and not held makes nothing here', async()=>{
    const queue = { onSubmittedWorkDone: ()=>({ then: (/** @type {() => void} */ done)=>done() }) };
    const { frames } = createFrameLatency({ queue, now: ()=>0 });
    assert.equal(await bytesMadeIn('webgpu/internal/latency.js', ()=>{
        for (let frame = 0; frame < 500; frame++)
        {
            const ticket = frames.recorded();
            assert.equal(frames.held(), null);
            frames.submitted(ticket);
        }
    }), 0);
});

test('a frame counts from the call until the device finishes the work submitted with it',
    async()=>{
        // A replay reaches the queue after its pipelines exist, so the frames a
        // call counts may not be on the queue yet: what the device finishes
        // before them says nothing about them.
        const gpu = createFakeDevice({ workDone: true });
        const latency = createFrameLatency({ queue: gpu.queue, limit: 1, now: ()=>0 });
        const replay = ()=>{
            /** @type {() => void} */
            let submit = ()=>{};
            const submitted = new Promise(resolve=>{
                submit = ()=>{
                    gpu.queue.submit([]);
                    resolve(undefined);
                };
            });
            return { submitted, submit };
        };
        gpu.queue.submit([]);
        const first = replay();
        const second = replay();
        assert.equal(latency.queued(first.submitted), null);
        const state = watch(latency.queued(second.submitted));
        gpu.finish();
        await drain();
        assert.equal(state.settled, false,
            'the work before the frames finished, and neither frame is on the queue');

        first.submit();
        await drain();
        assert.equal(state.settled, false, 'the first on the queue, and not finished');
        gpu.finish(1);
        await drain();
        assert.equal(state.settled, true, 'the first finished, and the second may answer');
    });

test('a bound of zero, or a queue that cannot say when work is done, holds nothing',
    async()=>{
        const unbounded = harness(0);
        for (let frame = 0; frame < 20; frame++)
        {
            assert.equal(unbounded.present(), null);
        }
        await drain();
        assert.deepEqual(unbounded.latency.diagnostics(), {
            limit: 0, counting: true, inFlight: 20, peak: 20, frames: 20, held: 0, heldMs: 0,
            waiting: 0, timed: 0, toQueueMs: 0, gpuMs: 0,
        }, 'the frames are still counted, so how far behind the device is can be read');

        const silent = createFrameLatency({ queue: createFakeDevice().queue });
        for (let frame = 0; frame < 20; frame++)
        {
            assert.equal(silent.queued(), null);
        }
        assert.equal(silent.diagnostics().counting, false);
        assert.equal(silent.diagnostics().frames, 0);
        assert.equal(createFrameLatency().queued(), null, 'nor does no queue at all');
    });

test('calls waiting at once go one at a time, oldest first, as the frames ahead finish',
    async()=>{
        // Two threads presenting, or two swap chains: one count, and each
        // call waits for the frames queued before its own.
        const h = harness(2);
        h.present();
        h.present();
        const third = watch(h.present());
        const fourth = watch(h.present());
        await drain();
        assert.deepEqual([third.settled, fourth.settled], [false, false]);
        h.gpu.finish(1);
        await drain();
        assert.deepEqual([third.settled, fourth.settled], [true, false]);
        h.gpu.finish(1);
        await drain();
        assert.deepEqual([third.settled, fourth.settled], [true, true]);
        assert.equal(h.latency.diagnostics().held, 2);
    });

test('a frame whose replay failed is finished as soon as that is known', async()=>{
    const h = harness(1);
    assert.equal(h.latency.queued(Promise.reject(new Error('the replay threw'))), null);
    const next = watch(h.present());
    await drain();
    assert.equal(next.settled, true, 'nothing of it will ever be on the queue to wait for');
});

test('a lost device, or a presenter that closes, lets every waiting call go', async()=>{
    const gpu = createFakeDevice({ workDone: true });
    /** @type {(info: any) => void} */
    let lose = ()=>{};
    const lost = new Promise(resolve=>{
        lose = resolve;
    });
    const latency = createFrameLatency({ queue: gpu.queue, limit: 1, device: { lost },
        now: ()=>0 });
    gpu.queue.submit([]);
    latency.queued();
    const waiting = watch(latency.queued());
    await drain();
    assert.equal(waiting.settled, false);
    lose({ reason: 'unknown' });
    await drain();
    assert.equal(waiting.settled, true, 'a lost device may never say it finished');
    assert.equal(latency.queued(), null, 'and nothing is held after it');

    const closing = harness(1);
    closing.present();
    const held = watch(closing.present());
    closing.latency.close();
    await drain();
    assert.equal(held.settled, true);
    assert.equal(closing.present(), null);
});

test('the diagnostics say how far behind the device is and how often a call waited',
    async()=>{
        let clock = 0;
        const gpu = createFakeDevice({ workDone: true });
        const latency = createFrameLatency({ queue: gpu.queue, limit: 2, now: ()=>clock });
        for (let frame = 0; frame < 3; frame++)
        {
            gpu.queue.submit([]);
            latency.queued();
        }
        await drain();
        assert.deepEqual(latency.diagnostics(), {
            limit: 2, counting: true, inFlight: 3, peak: 3, frames: 3, held: 1, heldMs: 0,
            waiting: 1, timed: 0, toQueueMs: 0, gpuMs: 0,
        });
        clock = 25;
        gpu.finish();
        await drain();
        assert.deepEqual(latency.diagnostics(), {
            limit: 2, counting: true, inFlight: 0, peak: 3, frames: 3, held: 1, heldMs: 25,
            waiting: 0, timed: 3, toQueueMs: 0, gpuMs: 25,
        }, 'and where the finished frames\' time went: all of it the GPU\'s');
    });

test('a finished frame is timed to its queue and on the GPU, a backed-up queue counted once',
    async()=>{
        const gpu = createFakeDevice({ workDone: true });
        let clock = 0;
        const latency = createFrameLatency({ queue: gpu.queue, limit: 0, now: ()=>clock });
        /** @type {() => void} */
        let replayed = ()=>{};
        const submitted = new Promise(resolve=>{
            replayed = ()=>resolve(undefined);
        });
        latency.queued(submitted);
        clock = 30;
        gpu.queue.submit([]);
        replayed();
        await drain();
        clock = 50;
        gpu.queue.submit([]);
        latency.queued();
        clock = 100;
        gpu.finish(1);
        await drain();
        clock = 120;
        gpu.finish(1);
        await drain();
        /** @type {number[]} */
        const times = [];
        latency.times(value=>times.push(value));
        assert.deepEqual(times, [2, 30, 90],
            'the first waited 30 ms for its replay and drew 70; the second, queued behind it, 20');
    });

test('a submitted frame waits directly on the queue', async()=>{
    const queue = { onSubmittedWorkDone: ()=>Promise.resolve() };
    const latency = createFrameLatency({ queue, limit: 0, now: ()=>0 });
    const frames = 1000;
    const run = async()=>{
        for (let i = 0; i < frames; i++)
        {
            latency.queued();
        }
        await drain();
    };
    await run();
    const made = await bytesMadeIn('webgpu/internal/latency.js', run, { windows: 3 });
    const { timed, inFlight } = latency.diagnostics();
    assert.equal(inFlight, 0);
    assert.ok(timed >= 2 * frames);
    // One promise reaction for the two times that belong to this fence.
    assert.ok(made < frames * 320, `${made / frames} bytes a submitted frame`);
});

test('a queue refusing its completion fence cannot strand a waiting frame', async()=>{
    const queue = { onSubmittedWorkDone: ()=>{
        throw new Error('device gone');
    } };
    const latency = createFrameLatency({ queue, limit: 1 });
    latency.queued();
    await latency.queued();
    await drain();
    const { timed, inFlight } = latency.diagnostics();
    assert.equal(timed, 0);
    assert.equal(inFlight, 0);
});

test('held near, the second frame waits for the first', async()=>{
    const h = harness();
    h.latency.near();
    assert.equal(h.present(), null);
    const second = h.present();
    assert.ok(second instanceof Promise);
    const state = watch(second);
    await drain();
    assert.equal(state.settled, false);
    h.gpu.finish();
    await drain();
    assert.equal(state.settled, true);
});
