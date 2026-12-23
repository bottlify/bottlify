/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    constantsStand, formConstants, keptConstants, layConstants, vertexLayoutOf,
} from './programmable.js';
import { vertexBuffersOf } from './pipeline.js';
import { createUniformArena } from '../../d3d8/render.js';
import { roomy } from '../../../cache/testing.fixture.js';
import { CONSTANT_FILE, createConstantFile } from '../../d3d9/shader.js';

/**
 * An arena whose array holds an earlier frame's floats, as one does once it
 * has been reset: what a block does not write reads those, unless cleared.
 */
const usedArena = ()=>{
    const arena = createUniformArena(4096, (name, length)=>roomy.api.hold(name, length));
    arena.block(4096).floats.fill(9);
    arena.reset();
    return arena;
};

/**
 * What a draw reads of a file through a shader that reaches `constants` registers.
 * @param {any} file @param {any} shader @param {any} kept @param {any} arena
 */
const drawn = (file, shader, kept, arena)=>{
    formConstants(file, { ownConstants: shader.constants, ...shader }, kept);
    return [...layConstants(file, shader, kept, arena)];
};

test('a float block is the shader\'s leading registers as they are at the draw', ()=>{
    const arena = usedArena();
    const file = createConstantFile(CONSTANT_FILE.vertex);
    file.setF(0, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], 3);
    const kept = keptConstants();
    const [first] = drawn(file, { constants: 3 }, kept, arena);
    assert.deepEqual([...first.floats], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    file.setF(1, [-1, -2, -3, -4], 1);
    const [second] = drawn(file, { constants: 3 }, kept, arena);
    assert.deepEqual([...second.floats], [1, 2, 3, 4, -1, -2, -3, -4, 9, 10, 11, 12]);
    assert.deepEqual([...first.floats], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
        'a block taken before keeps what it was');
    const [fewer] = drawn(file, { constants: 1 }, kept, arena);
    assert.deepEqual([...fewer.floats], [1, 2, 3, 4]);
    const [none] = drawn(file, { constants: 0 }, kept, arena);
    assert.deepEqual([...none.floats], [0, 0, 0, 0], 'a block is never empty');
});

test('a register no shader reads lays nothing; one it reads lays a block', ()=>{
    const arena = usedArena();
    const file = createConstantFile(CONSTANT_FILE.vertex);
    const kept = keptConstants();
    const shader = { constants: 2, readsInts: true };
    const [floats, ints, ...rest] = drawn(file, shader, kept, arena);
    assert.equal(rest.length, 0, 'no booleans, which the shader does not read');
    file.setF(2, [5, 5, 5, 5], 1);
    file.setB(0, [1], 1);
    file.setF(0, [0, 0, 0, 0], 1);
    assert.deepEqual(drawn(file, shader, kept, arena), [floats, ints], 'the same blocks');
    file.setI(7, [1, 2, 3, 4], 1);
    const [still, others] = drawn(file, shader, kept, arena);
    assert.equal(still, floats, 'the floats did not change');
    assert.notEqual(others, ints);
    // The bits, not the numbers: a negative zero is another value.
    file.setF(0, [-0, 0, 0, 0], 1);
    assert.notEqual(drawn(file, shader, kept, arena)[0], floats);
    arena.reset();
    assert.notEqual(drawn(file, shader, kept, arena)[1], others, 'none outlives its frame');
});

test('a float block reads zero past the program\'s registers', ()=>{
    const arena = usedArena();
    const file = createConstantFile(CONSTANT_FILE.vertex);
    file.floats.fill(1);
    const reach = CONSTANT_FILE.vertex.floats;
    for (const own of [reach, 3])
    {
        const [block] = drawn(file, { constants: own + 2, ownConstants: own }, keptConstants(),
            arena);
        assert.equal(block.floats.length, own * 4 + 8);
        assert.ok(block.floats.subarray(0, own * 4).every(value=>value === 1));
        assert.deepEqual([...block.floats.subarray(own * 4)], [0, 0, 0, 0, 0, 0, 0, 0]);
    }
});

test('another file of the same stage is copied from, not the first one\'s views', ()=>{
    const arena = usedArena();
    const kept = keptConstants();
    const one = createConstantFile(CONSTANT_FILE.pixel);
    const other = createConstantFile(CONSTANT_FILE.pixel);
    one.setF(0, [1, 1, 1, 1, 2, 2, 2, 2], 2);
    other.setF(0, [3, 3, 3, 3, 4, 4, 4, 4], 2);
    assert.deepEqual([...drawn(one, { constants: 2 }, kept, arena)[0].floats],
        [1, 1, 1, 1, 2, 2, 2, 2]);
    assert.deepEqual([...drawn(other, { constants: 2 }, kept, arena)[0].floats],
        [3, 3, 3, 3, 4, 4, 4, 4]);
});

test('an element past its stream\'s stride reads the vertex\'s last bytes', ()=>{
    // One declaration naming four coordinate sets and a lightmap's at 24, bound
    // over a mesh of two sets at a stride of 16: the sets past the vertex, and
    // the lightmap's, read its last set (at 12), not the next vertex's first.
    const elements = [
        { Stream: 0, Offset: 0, Type: 2, Usage: 0, UsageIndex: 0 },
        { Stream: 1, Offset: 8, Type: 15, Usage: 5, UsageIndex: 0 },
        { Stream: 1, Offset: 16, Type: 15, Usage: 5, UsageIndex: 2 },
        { Stream: 1, Offset: 24, Type: 15, Usage: 10, UsageIndex: 0 },
    ];
    const wanted = [
        { location: 0, usage: 0, usageIndex: 0, register: 0 },
        { location: 1, usage: 5, usageIndex: 0, register: 1 },
        { location: 2, usage: 5, usageIndex: 2, register: 2 },
        { location: 3, usage: 10, usageIndex: 0, register: 3 },
    ];
    const { layout, error } = vertexLayoutOf(elements, wanted, 12, ()=>16);
    assert.equal(error, null);
    assert.deepEqual(layout?.streams, [{ stream: 1, stride: 16 }]);
    const buffers = vertexBuffersOf(12, layout?.attributes ?? [], layout?.streams);
    assert.deepEqual(buffers.map(buffer=>
        buffer.attributes.map(one=>[one.shaderLocation, one.offset])),
    [[[0, 0]], [[1, 8], [2, 12], [3, 12]]]);
});

test('an element wider than its stream\'s stride is still refused', ()=>{
    const { error } = vertexLayoutOf([{ Stream: 1, Offset: 0, Type: 3, Usage: 5, UsageIndex: 0 }],
        [{ location: 0, usage: 5, usageIndex: 0, register: 0 }], 12, ()=>8);
    assert.equal(error, 'element past the stride of 8');
});

test('a stage\'s constants stand until something it reads by is another', ()=>{
    const arena = usedArena();
    const file = createConstantFile(CONSTANT_FILE.vertex);
    const other = createConstantFile(CONSTANT_FILE.vertex);
    const shader = { constants: 2, ownConstants: 2, readsInts: true };
    const kept = keptConstants();
    /** @param {number | undefined} state */
    const lay = state=>{
        formConstants(file, shader, kept);
        layConstants(file, shader, kept, arena, state);
    };
    const stands = (state = 1)=>constantsStand(file, shader, kept, arena, state);
    assert.equal(stands(), false, 'nothing laid');
    lay(1);
    assert.equal(stands(), true);
    assert.equal(stands(2), false, 'another state');
    assert.equal(constantsStand(file, { ...shader }, kept, arena, 1), false, 'another shader');
    assert.equal(constantsStand(other, shader, kept, arena, 1), false, 'another file');
    // Every way to write the files.
    for (const write of [()=>file.setF(9, [1, 2, 3, 4], 1), ()=>file.setI(0, [1, 2, 3, 4], 1),
        ()=>file.setB(3, [1], 1), ()=>file.assign(other), ()=>file.clear()])
    {
        write();
        assert.equal(stands(), false, `${write}`);
        lay(1);
        assert.equal(stands(), true);
    }
    arena.reset();
    assert.equal(stands(), false, 'another frame');
    lay(undefined);
    assert.equal(constantsStand(file, shader, kept, arena, undefined), false, 'no version told');
    const own = keptConstants(false);
    formConstants(file, shader, own);
    layConstants(file, shader, own, arena, 1);
    assert.equal(constantsStand(file, shader, own, arena, 1), false, 'each draw its own');
});
