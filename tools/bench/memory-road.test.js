/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../../modules/cork/src/testing/workspace.preload.js';
import { heapProgram, NO_HEAP } from '../fixtures/heap-program.mjs';
import { runArm } from '../lib/memory-road-arm.mjs';
import { refusal, verdict, waysOf } from './memory-road.mjs';

const MIB = 2 ** 20;
const CORE = new URL('../../modules/core/src/app.js', import.meta.url).href;

for (const scattered of [false, true])
{
    test(`the program sums its heap alike on both roads, and each arm says which it is on: ${
        scattered ? 'scattered' : 'in order'}`, async()=>{
        const shape = { heap: 4 * MIB, stretch: 32 * 1024, repeats: 2, scattered };
        const of = (/** @type {number} */ passes)=>heapProgram({ ...shape, passes });
        // The program itself, in this one's numbers.
        const sumOf = (/** @type {number} */ passes)=>{
            const words = new Uint32Array(shape.heap / 4);
            const each = shape.stretch / 4;
            let sum = 1;
            for (let turn = 0; turn < passes * words.length * shape.repeats; turn++)
            {
                const within = Math.floor(turn / (each * shape.repeats)) * each % words.length;
                sum = scattered ? Math.imul(sum, 1103515245) + 12345 >>> 0 : sum;
                const at = within + (scattered ? sum >>> 32 - Math.log2(each)
                    : each - 1 - turn % each);
                words[at] = sum = sum + words[at] >>> 0;
            }
            return sum & 0x7fffffff;
        };
        for (const [at, way] of waysOf([1024]).entries())
        {
            const answer = await runArm({ core: CORE, short: of(1), long: of(2),
                options: way.options });
            assert.deepEqual(answer.codes, [sumOf(1), sumOf(2)], way.name);
            assert.equal(answer.oneRun, at === 0);
            assert.equal(refusal(way, answer, null), null);
        }
    });
}

test('a heap of a part of a stretch is refused', ()=>{
    assert.throws(()=>heapProgram({ heap: 100, stretch: 64, repeats: 1, passes: 1 }), RangeError);
    assert.throws(()=>heapProgram({ heap: 192, stretch: 96, repeats: 1, passes: 1,
        scattered: true }), RangeError);
});

test('an arm off its road, without its heap or with another sum is no measurement', ()=>{
    const way = { name: 'off', options: {}, road: false };
    const answer = { ms: 1, codes: [1, 2], oneRun: false, why: null };
    assert.equal(refusal(way, answer, [1, 2]), null);
    assert.match(refusal(way, { ...answer, oneRun: true }, null) ?? '', /not measured/);
    assert.match(refusal({ name: 'a', options: {} }, { ...answer, oneRun: null }, null) ?? '',
        /not measured/);
    assert.match(refusal(way, { ...answer, codes: [1, NO_HEAP] }, null) ?? '', /no heap/);
    assert.match(refusal(way, answer, [1, 3]) ?? '', /another sum/);
});

test('arms are judged by the rounds they won against the first', ()=>{
    const row = (/** @type {number} */ rate, oneRun = true)=>({ way: 'w', rate, oneRun });
    const lines = verdict([[row(1, false), row(2)], [row(2, false), row(3)],
        [row(3, false), row(2)]]);
    assert.match(lines[0], /oneRun false {2}2\.00 G\/s \(1\.00-3\.00\)$/);
    assert.match(lines[1], /oneRun true .* x1\.50 of the first, faster in 2 of 3$/);
});
