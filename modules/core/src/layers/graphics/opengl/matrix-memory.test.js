/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as matrices from './matrix.js';
import { bytesMadeIn } from './allocation-by-file.fixture.js';
import { glRun } from './run.fixture.js';
import { liesIn } from '../../../system/buffer-now.js';

/**
 * Where the matrices lie and what working on them costs. The module is read
 * as a namespace rather than by names, so a matrix module that keeps its own
 * memory fails here on what it does, not on what it exports.
 */
const M = /** @type {any} */ (matrices);

test('a context\'s matrices lie in one place of the run\'s memory, every cell a view of it', ()=>{
    assert.equal(typeof M.placeMatrices, 'function', 'the matrices are placed in the run');
    const before = glRun.figures().places;
    const placed = M.placeMatrices(glRun, 16);
    const cells = [placed.modelview.current, placed.projection.current, placed.texture[15].current,
        placed.operand, placed.product, placed.mvp, placed.inverse, placed.transposed];
    for (const cell of cells)
    {
        assert.ok(liesIn(cell, glRun.memory), 'a cell is a view of the run\'s memory');
    }
    assert.deepEqual([...placed.modelview.current], [...M.IDENTITY], 'a stack starts at identity');
    placed.give();
    placed.give();
    assert.deepEqual(glRun.figures().places, before, 'and given back once, whole');
});

test('an operation on matrices writes where it is told and makes nothing', async()=>{
    /** Every cell made before the count starts. */
    const cell = ()=>new Float64Array(16);
    const current = cell();
    const operand = cell();
    const product = cell();
    const inverse = cell();
    const transposed = cell();
    current.set([2, 0, 0, 0, 0, 3, 0, 0, 0, 0, 4, 0, 1, 2, 3, 1]);
    const work = ()=>{
        for (let n = 0; n < 20000; n++)
        {
            M.identity(product);
            M.multiply(current, M.translation(operand, n, 2, 3), product);
            M.multiply(product, M.rotation(operand, [n, 0, 0, 1]), product);
            M.multiply(product, M.scaling(operand, 2, 2, 2), product);
            M.ortho(operand, 0, 640, 480, 0, -1, 1);
            M.frustum(operand, -1, 1, -1, 1, 1, 100);
            M.transpose(M.invert(current, inverse), transposed);
        }
    };
    // Warm: what compiling and tiering the loop makes is not the operations'.
    for (let round = 0; round < 5; round++)
    {
        work();
    }
    const bytes = await bytesMadeIn('opengl/matrix.js', work, { windows: 5 });
    // A matrix of its own came to 128 bytes and its view, a result each.
    assert.ok(bytes < 4096, `${bytes} bytes made for 20000 rounds of every operation`);
    assert.ok(product.some(value=>value !== 0) && transposed.some(value=>value !== 0),
        'and the results are where the calls were told to put them');
});

test('a stack pushes, pops and settles in its own cells, and the version moves only where a'
    + ' value changed', async()=>{
    const placed = M.placeMatrices(glRun, 1);
    const stack = placed.modelview;
    const current = stack.current;
    const translated = M.translation(new Float64Array(16), 1, 2, 3);
    M.settle(placed, stack, translated);
    assert.equal(placed.version, 1);
    M.settle(placed, stack, Float32Array.from(translated));
    assert.equal(placed.version, 1, 'the same sixteen values again move nothing');
    assert.equal(M.push(stack), true);
    M.settle(placed, stack, M.IDENTITY);
    assert.equal(placed.version, 2);
    assert.equal(M.pop(placed, stack), true);
    assert.equal(placed.version, 3, 'a pop that changes the current matrix moves it');
    assert.deepEqual([...current], [...translated], 'the saved matrix is current again');
    assert.equal(stack.current, current, 'in the same cell');
    assert.equal(M.pop(placed, stack), false, 'nothing saved: an underflow');
    for (let depth = 1; depth < stack.limit; depth++)
    {
        assert.equal(M.push(stack), true);
    }
    assert.equal(M.push(stack), false, 'past the limit: an overflow');
    const work = ()=>{
        for (let n = 0; n < 20000; n++)
        {
            M.pop(placed, stack);
            M.push(stack);
            M.settle(placed, stack, translated);
        }
    };
    for (let round = 0; round < 5; round++)
    {
        work();
    }
    const bytes = await bytesMadeIn('opengl/matrix.js', work, { windows: 5 });
    assert.ok(bytes < 4096, `${bytes} bytes made for 20000 pops, pushes and loads`);
    placed.give();
});

test('a context places its matrices when first asked and gives them back when deleted; a root'
    + ' gives back those of the contexts no program deleted when it closes', async()=>{
    const { createOpenglRoot } = await import('./root.js');
    const used = ()=>glRun.figures().places;
    const before = used();
    const root = createOpenglRoot({ run: glRun });
    const deleted = root.CreateContext({ processor: true });
    const kept = root.CreateContext({ processor: true });
    assert.deepEqual(used(), before, 'a context that needs no matrix places none');
    deleted.glLoadIdentity();
    kept.glTranslatef(1, 2, 3);
    assert.notDeepEqual(used(), before, 'each placed its own');
    assert.ok(liesIn(kept.matrices.modelview.current, glRun.memory));
    deleted.destroy();
    root.close();
    assert.deepEqual(used(), before, 'every place is the run\'s again');
    kept.destroy();
    assert.deepEqual(used(), before, 'and a context deleted after gives nothing twice');
});
