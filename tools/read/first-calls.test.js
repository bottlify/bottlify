/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { densest, firstCallsOf, fitted, msWithin, short } from './first-calls.mjs';

/** A function's first call on a thread, as the browser traces it, in ms. */
const call = (/** @type {number} */ tid, /** @type {number} */ at, /** @type {number} */ ms,
    index = 0, bytes = 1024)=>[
    { ph: 'X', name: 'wasm.CompileBaseline', pid: 1, tid, ts: (at + ms / 10) * 1000,
        dur: ms * 800, args: { bodySize: bytes } },
    { ph: 'X', name: 'wasm.CompileLazy', pid: 1, tid, ts: at * 1000, dur: ms * 1000,
        tdur: ms * 500, args: { func_index: index } },
];

test('first calls are read by thread, each with its body\'s size', ()=>{
    const threads = firstCallsOf([...call(7, 200, 40, 3, 150_000), ...call(7, 100, 10, 2),
        ...call(8, 100, 5), { ph: 'X', name: 'V8.GC', pid: 1, tid: 7, ts: 0, dur: 9 }]);
    assert.deepEqual([...threads.keys()].sort(), ['1:7', '1:8']);
    assert.deepEqual(threads.get('1:7'), [{ at: 100, ms: 10, cpu: 5, index: 2, bytes: 1024 },
        { at: 200, ms: 40, cpu: 20, index: 3, bytes: 150_000 }]);
    assert.equal(firstCallsOf([]).size, 0);
});

test('a stretch counts only what lies in it, and the densest do not lie over each other', ()=>{
    const calls = firstCallsOf([...call(7, 0, 10), ...call(7, 100, 40), ...call(7, 145, 30),
        ...call(7, 500, 20)]).get('1:7') ?? [];
    assert.equal(msWithin(calls, 120, 150), 25);
    const found = densest(calls, 60, 3);
    assert.deepEqual(found.map(one=>[one.from, one.ms, one.calls.length]),
        [[100, 55, 2], [500, 20, 1], [0, 10, 1]]);
});

test('a call of under a millisecond is not written as none', ()=>{
    assert.deepEqual([0.02, 0.4, 9.94, 9.96, 87.3].map(short), ['0.0', '0.4', '9.9', '10', '87']);
});

test('the two clocks are laid where the long slices hold the most first calls', ()=>{
    // The trace's clock is 1000 ms ahead; the other thread compiles too, never in a slice.
    const threads = firstCallsOf([...call(7, 1500, 80), ...call(7, 1583, 90),
        ...call(7, 3010, 60), ...call(8, 1900, 90)]);
    const slices = [{ startedAt: 495, ms: 180 }, { startedAt: 2010, ms: 61 },
        { startedAt: 1200, ms: 8 }];
    const fit = fitted(threads, slices);
    assert.equal(fit?.thread, '1:7');
    assert.ok(Math.abs((fit?.offset ?? 0) - 1000) <= 5, `${fit?.offset}`);
    assert.equal(fit?.held, 230);
    assert.equal(fit?.of, 241);
    assert.equal(fitted(threads, [{ startedAt: 0, ms: 5 }]), null, 'no long slice, no fit');
});
