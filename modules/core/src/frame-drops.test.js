/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Frame drops told apart by what grew: a run of ordinary 16 ms frames with one
 * drop of each cause among them, each named by the part of the frame that
 * grew past the ordinary frame's; and the rates of the slowest frames.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { frameDrops } from './frame-drops.js';

/**
 * A report of frames that have times: its rates, never a not-measured one.
 *
 * @param {import('./frame-drops.js').FrameLike[]} frames
 * @returns {import('./frame-drops.js').DropReport}
 */
const measured = frames=>{
    const report = frameDrops(frames);
    assert.ok(!('notMeasured' in report), 'frames with times are measured');
    return report;
};

/**
 * An ordinary frame: 10 ms of the guest, 4 of ours, 2 parked, a million
 * instructions, a few interpreted, one module instantiated.
 *
 * @param {Partial<import('./frame-drops.js').FrameLike>} [change]
 * @returns {import('./frame-drops.js').FrameLike}
 */
const frame = (change = {})=>({
    ms: 16, byKind: { guest: 10, host: 4, gpu: 0, present: 0 }, idleMs: 2, waits: 0,
    compiles: 1, instructions: 1e6, notes: { interpreted: 100, heapDelta: 1000 },
    longest: { name: 'trap', ms: 1 }, ...change,
});

test('each drop is named by the part of the frame that grew past the ordinary one', ()=>{
    const frames = Array.from({ length: 200 }, (_, index)=>({ ...frame(), index }));
    /** @type {[number, Partial<import('./frame-drops.js').FrameLike>, string][]} */
    const cases = [
        [10, { ms: 60, byKind: { guest: 54, host: 4 }, compiles: 9 }, 'translation'],
        [20, { ms: 60, byKind: { guest: 54, host: 4 }, notes: { interpreted: 3e5 } },
            'translation'],
        [30, { ms: 60, byKind: { guest: 54, host: 4 }, instructions: 5e6 }, 'guest work'],
        [35, { ms: 60, byKind: { guest: 54, host: 4 }, instructions: undefined,
            notes: { interpreted: 100, instructions: 5e6 } }, 'guest work'],
        [40, { ms: 60, byKind: { guest: 54, host: 4 } }, 'guest slower'],
        [50, { ms: 60, byKind: { guest: 10, host: 48 }, longest: { name: 'drive', ms: 40 } },
            'host drive'],
        [60, { ms: 60, idleMs: 46, waits: 3 }, 'fetch'],
        [70, { ms: 60, idleMs: 46 }, 'waiting'],
        [80, { ms: 60, notes: { heapDelta: -50e6 } }, 'outside the engine: garbage collection'],
        [90, { ms: 60 }, 'outside the engine'],
    ];
    for (const [index, change] of cases)
    {
        frames[index] = { ...frame(change), index };
    }
    const report = measured(frames);
    assert.equal(report.frames, 200);
    assert.equal(report.medianMs, 16);
    assert.equal(report.gpu, 'not measured', 'the record carries no GPU time');
    assert.deepEqual(report.drops.map(drop=>[drop.index, drop.cause]),
        cases.map(([index, , cause])=>[index, cause]));
    assert.equal(report.drops[0].excessMs, 44, 'past the median frame');
    assert.deepEqual(report.byCause, {
        'translation': 2, 'guest work': 2, 'guest slower': 1, 'host drive': 1, 'fetch': 1,
        'waiting': 1, 'outside the engine: garbage collection': 1, 'outside the engine': 1,
    });
});

test('the mean rate, the slowest 1% and 0.1% as rates, and the worst frames', ()=>{
    // 990 frames of 10 ms, 9 of 50 ms and one of 200 ms.
    const frames = [
        ...Array.from({ length: 990 }, ()=>frame({ ms: 10 })),
        ...Array.from({ length: 9 }, ()=>frame({ ms: 50 })),
        frame({ ms: 200 }),
    ];
    const report = measured(frames);
    assert.equal(report.fps.toFixed(3), (1000 * 1000 / (9900 + 450 + 200)).toFixed(3));
    assert.equal(report.low1, 1000 / ((9 * 50 + 200) / 10), 'the slowest ten frames');
    assert.equal(report.low01, 5, 'the slowest frame alone');
    assert.deepEqual(report.worstMs, [200, 50, 50, 50, 50]);
    assert.equal(report.drops.length, 10, 'every frame over twice the median');
});

test('no frames is no report, not zeros dressed as one', ()=>{
    for (const frames of [[], [{ ms: 0, byKind: {} }]])
    {
        const report = /** @type {any} */ (frameDrops(frames));
        assert.match(report.notMeasured, /^not measured/);
        assert.equal('fps' in report || 'frames' in report || 'medianMs' in report, false,
            'no rate or count of 0 that reads as a stopped run');
        assert.deepEqual(report.drops, []);
    }
});

test('a frame twice the median that a 60 Hz display would not miss is no drop', ()=>{
    const frames = [...Array.from({ length: 100 }, ()=>frame({ ms: 1.5 })), frame({ ms: 4 }),
        frame({ ms: 20 })];
    assert.deepEqual(frameDrops(frames).drops.map(drop=>drop.ms), [20]);
});

test('a frame parked on the graphics worker is named by what the worker spent it on', ()=>{
    // The worker's sums grow into each frame; an ordinary frame's GPU took 6 ms
    // and its queueing (pipelines, replay) 2.
    /** @param {Partial<import('./frame-drops.js').FrameLike>} [change] */
    const drawn = (change = {})=>frame({ ...change, notes: { interpreted: 100, heapDelta: 1000,
        gfxFrames: 1, gfxToQueueMs: 2, gfxGpuMs: 6, ...change.notes } });
    const frames = Array.from({ length: 100 }, (_, index)=>({ ...drawn(), index }));
    /** @type {[number, Partial<import('./frame-drops.js').FrameLike>, string][]} */
    const cases = [
        [10, { ms: 60, idleMs: 46, notes: { gfxGpuMs: 50 } }, 'graphics worker: GPU'],
        [20, { ms: 60, notes: { gfxToQueueMs: 44 } }, 'graphics worker: to the queue'],
        [30, { ms: 60, idleMs: 46, notes: { gfxGpuMs: 8 } }, 'waiting'],
        [40, { ms: 60, byKind: { guest: 54, host: 4 }, instructions: 5e6,
            notes: { gfxGpuMs: 50 } }, 'guest work'],
    ];
    for (const [index, change] of cases)
    {
        frames[index] = { ...drawn(change), index };
    }
    const report = measured(frames);
    assert.equal(report.gpu, 'measured', 'the frames carry the worker\'s GPU time');
    assert.deepEqual(report.drops.map(drop=>[drop.index, drop.cause]),
        cases.map(([index, , cause])=>[index, cause]));
});

test('a little new code in a long frame does not name it: only what took its time does', ()=>{
    const frames = Array.from({ length: 100 }, (_, index)=>({ ...frame({ compiles: 0,
        notes: { interpreted: 0, translateMs: 0 } }), index }));
    const long = { ms: 60, byKind: { guest: 54, host: 4 } };
    // A game's frame that did more: some modules, a few hundred steps, 2 ms of 44 translating.
    frames[10] = { ...frame({ ...long, compiles: 6, instructions: 5e6,
        notes: { interpreted: 400, translateMs: 2 } }), index: 10 };
    frames[20] = { ...frame({ ...long, compiles: 6,
        notes: { interpreted: 400, translateMs: 2 } }), index: 20 };
    frames[30] = { ...frame({ ...long, compiles: 6,
        notes: { interpreted: 400, translateMs: 25 } }), index: 30 };
    assert.deepEqual(measured(frames).drops.map(drop=>drop.cause),
        ['guest work', 'guest slower', 'translation']);
});

test('translating inside the guest\'s slices is translation, and an unread heap is said', ()=>{
    const frames = Array.from({ length: 100 }, (_, index)=>({ ...frame(), index }));
    frames[50] = { ...frame({ ms: 60, byKind: { guest: 54, host: 4 },
        notes: { interpreted: 100, translateMs: 40 } }), index: 50 };
    const report = measured(frames);
    assert.deepEqual(report.drops.map(drop=>drop.cause), ['translation']);
    assert.equal(report.gc, 'measured', 'these frames carry the heap');
    const unread = measured(frames.map(one=>({ ...one, notes: { interpreted: 100 } })));
    assert.equal(unread.gc, 'not measured', 'a worker\'s frames do not');
});
