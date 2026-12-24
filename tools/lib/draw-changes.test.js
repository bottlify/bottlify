/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { constantReads }
    from '../../modules/core/src/layers/graphics/webgpu/internal/shader-reads.fixture.js';
import { CHANGED_BUCKETS, changeLines, createDrawChanges } from './draw-changes.mjs';

const HEAD = ['@group(1) @binding(0) var<uniform> c: array<vec4f, 4>;',
    '@group(1) @binding(1) var<uniform> ci: array<vec4i, 16>;',
    '@group(1) @binding(2) var<uniform> cb: array<vec4u, 4>;'];

/** A module that reads what `body` names. @param {string} body */
const moduleOf = body=>({
    reads: constantReads([...HEAD, 'const _alphaRef = 3;', body].join('\n')) });

const plain = moduleOf('let a = c[0] + c[_alphaRef]; // c[2]');
const counted = moduleOf('for (var i = 0; i < ci[2].x; i++) { if (cb[1][3] != 0u) { a = c[1]; } }');
const indexed = moduleOf('let a = c[1 + i32(a0.xxxx.x)];');

/** A draw of one module in both stages. @param {any} module @param {number[]} floats
 * @param {number} [int] @param {any[]} [samplers] */
const drawOf = (module, floats, int = 0, samplers = [])=>{
    const stage = { module, reads: module.reads, bits: { c: Uint32Array.from({ length: 16 },
        (_, k)=>floats[k >> 2]), ci: new Uint32Array(64).fill(int), cb: new Uint32Array(16) } };
    return { vertex: stage, pixel: stage, groups: [null, null, { group: { entries:
        samplers.map(resource=>({ resource })) } }] };
};

test('a stage\'s reads are the registers its code names, a constant\'s name worked out', ()=>{
    assert.deepEqual(plain.reads.c?.registers, [0, 3]);
    assert.deepEqual(plain.reads.ci?.registers, []);
    assert.deepEqual([counted.reads.ci?.registers, counted.reads.cb?.registers], [[2], [1]]);
    assert.equal(indexed.reads.c?.whole, true);
    assert.deepEqual(indexed.reads.c?.registers, [0, 1, 2, 3]);
});

test('a register no shader reads, and an integer none does, change nothing', ()=>{
    const changes = createDrawChanges();
    changes.draw(drawOf(plain, [1, 1, 1, 1]));
    changes.draw(drawOf(plain, [1, 2, 1, 1], 7));
    changes.draw(drawOf(plain, [5, 2, 1, 1], 7));
    changes.draw(drawOf(plain, [5, 2, 1, 1], 8));
    changes.frame();
    const { vertex } = changes.counts();
    assert.equal(vertex.registersChanged, 2 + 0 + 1 + 0);
    assert.deepEqual(vertex.byChanged.slice(0, 3), [2, 1, 1]);
    // Bound, c1 is part of the block, though not read: the second draw's is another.
    assert.equal(vertex.sameAsBefore, 1);
    assert.equal(vertex.whereChanged, 3 * 256);
    assert.equal(vertex.everyDraw, 4 * 256);
    assert.equal(vertex.byChanged.length, CHANGED_BUCKETS.length);
});

test('an integer a shader reads makes another block; a block met again in the frame is said', ()=>{
    const changes = createDrawChanges();
    changes.draw(drawOf(counted, [1, 1, 1, 1], 1, ['a', 's', 'b', 's']));
    changes.draw(drawOf(counted, [1, 1, 1, 1], 2, ['a', 's', 'c', 's']));
    changes.draw(drawOf(counted, [1, 1, 1, 1], 1, ['a', 's', 'c', 's']));
    changes.frame();
    changes.draw(drawOf(counted, [1, 1, 1, 1], 1, ['a', 's', 'c', 's']));
    changes.frame();
    const { vertex, samplers } = changes.counts();
    assert.equal(vertex.sameAsBefore, 0, 'none is kept past its frame');
    assert.equal(vertex.metInFrame, 1);
    assert.equal(vertex.readsInts, 4);
    assert.deepEqual([samplers.bound, samplers.changed, samplers.same], [8, 2 + 1 + 0 + 2, 1]);
});

test('what cannot be told is said to be not measured', ()=>{
    assert.match(changeLines(createDrawChanges().counts())[0], /not measured/);
    const zeros = createDrawChanges();
    zeros.draw(drawOf(plain, [0, 0, 0, 0]));
    zeros.frame();
    assert.ok(changeLines(zeros.counts()).some(line=>/every vertex register is zero/.test(line)));
});
