/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IDENTITY, STACK_LIMITS, frustum, invert, multiply, ortho, rotation, scaling,
    translation, transpose }
    from './matrix.js';

/** A matrix for a result, which every function writes into. */
const m16 = ()=>new Float64Array(16);

/**
 * Pure arithmetic, so there is no context here to tear down; the stack
 * behaviour that needs one is in context.test.js and asserts it there.
 *
 * Every assertion is a number that a transposed implementation gets wrong.
 * Checking that a multiply happened proves nothing at all.
 */

/** @param {ArrayLike<number>} m @param {number[]} v */
function transform(m, v){
    const out = [0, 0, 0, 0];
    for (let row = 0; row < 4; row++)
    {
        let sum = 0;
        for (let column = 0; column < 4; column++)
        {
            sum += m[column * 4 + row] * v[column];
        }
        out[row] = sum;
    }
    return out;
}

/**
 * @param {ArrayLike<number>} actual
 * @param {number[]} expected
 * @param {string} message
 */
function assertClose(actual, expected, message){
    assert.equal(actual.length, expected.length, message);
    for (let i = 0; i < expected.length; i++)
    {
        assert.ok(Math.abs(actual[i] - expected[i]) < 1e-9,
            `${message}: element ${i} is ${actual[i]}, expected ${expected[i]}`);
    }
}

test('translation lives in elements twelve through fourteen', ()=>{
    const m = translation(m16(), 1, 2, 3);

    assert.equal(m[12], 1);
    assert.equal(m[13], 2);
    assert.equal(m[14], 3);
    assert.equal(m[3], 0, 'and not in the fourth element of the first column');
    assert.equal(m[7], 0);
    assert.equal(m[11], 0);
});

test('a known four by four product comes out element for element', ()=>{
    const a = Float64Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
    const b = Float64Array.from([
        17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32,
    ]);

    assertClose(multiply(a, b, m16()), [
        538, 612, 686, 760,
        650, 740, 830, 920,
        762, 868, 974, 1080,
        874, 996, 1118, 1240,
    ], 'a times b');

    // The other order is a different matrix, which is the whole reason the
    // argument order of glMultMatrixf matters.
    assertClose(multiply(b, a, m16()), [
        250, 260, 270, 280,
        618, 644, 670, 696,
        986, 1028, 1070, 1112,
        1354, 1412, 1470, 1528,
    ], 'b times a');
});

test('the product applies its right operand to a vector first', ()=>{
    const m = multiply(translation(m16(), 10, 0, 0), scaling(m16(), 2, 2, 2), m16());

    assertClose(transform(m, [1, 0, 0, 1]), [12, 0, 0, 1],
        'scaled by two, then moved by ten');
    const other = multiply(scaling(m16(), 2, 2, 2), translation(m16(), 10, 0, 0), m16());
    assertClose(transform(other, [1, 0, 0, 1]),
        [22, 0, 0, 1], 'and the other way round the translation is scaled too');
});

test('a rotation about z by ninety degrees turns x into y', ()=>{
    const m = rotation(m16(), [90, 0, 0, 1]);

    assertClose(transform(m, [1, 0, 0, 1]), [0, 1, 0, 1], 'x becomes y');
    assertClose(transform(m, [0, 1, 0, 1]), [-1, 0, 0, 1], 'and y becomes minus x');
});

test('a zero-length rotation axis yields the identity rather than a matrix of NaN', ()=>{
    assertClose(rotation(m16(), [45, 0, 0, 0]), [...IDENTITY], 'degenerate axis');
});

test('an orthographic projection maps its box onto the clip cube', ()=>{
    const m = m16();
    assert.ok(ortho(m, 0, 640, 480, 0, -1, 1));

    assertClose(transform(m, [0, 0, 0, 1]), [-1, 1, 0, 1], 'the top left corner');
    assertClose(transform(m, [640, 480, 0, 1]), [1, -1, 0, 1], 'the bottom right one');
});

test('a degenerate orthographic box is refused rather than divided by zero', ()=>{
    const m = m16();
    assert.equal(ortho(m, 0, 0, 0, 480, -1, 1), false);
    assert.equal(ortho(m, 0, 640, 480, 480, -1, 1), false);
    assert.equal(ortho(m, 0, 640, 480, 0, 1, 1), false);
    assert.deepEqual([...m], [...m16()], 'and nothing written');
});

test('a frustum is the one projection with a minus one in element eleven', ()=>{
    const m = m16();
    assert.ok(frustum(m, -1, 1, -1, 1, 1, 100));

    assert.equal(m[11], -1, 'w comes from negated z');
    assert.equal(m[15], 0);
    assertClose([m[10]], [-101 / 99], 'the depth scale');
    assertClose([m[14]], [-200 / 99], 'and the depth offset');
});

test('a frustum with a non-positive near or far plane is refused', ()=>{
    assert.equal(frustum(m16(), -1, 1, -1, 1, 0, 100), false);
    assert.equal(frustum(m16(), -1, 1, -1, 1, 1, 0), false);
    assert.equal(frustum(m16(), -1, 1, -1, 1, -1, 100), false);
});

test('the stacks are the depths the specification requires and no deeper', ()=>{
    assert.equal(STACK_LIMITS.modelview, 32);
    assert.equal(STACK_LIMITS.projection, 2);
    assert.equal(STACK_LIMITS.texture, 2);
});

test('a transpose swaps rows and columns of a column-major matrix', ()=>{
    const m = translation(m16(), 1, 2, 3);
    const t = transpose(m, m16());
    // The translation lives in elements 12..14 of a column-major matrix, so
    // the transpose moves it into elements 3, 7 and 11.
    assertClose([t[3], t[7], t[11]], [1, 2, 3], 'the translation moved to the last column');
    assertClose([t[12], t[13], t[14]], [0, 0, 0], 'and left the last row');
    assertClose(transpose(t, m16()), [...m], 'transposing twice is the identity');
    assertClose(transpose(t, t), [...m], 'and in place, where out is the matrix itself');
});

test('an inverse multiplies back to the identity, and a singular matrix has none', ()=>{
    const m = multiply(translation(m16(), 4, -2, 7), rotation(m16(), [35, 1, 2, 3]), m16());
    multiply(m, scaling(m16(), 2, 3, 4), m);
    const inv = invert(m, m16());
    assertClose(multiply(m, inv, m16()), [...IDENTITY], 'M * M^-1 = I');
    assertClose(multiply(inv, m, m16()), [...IDENTITY], 'M^-1 * M = I');
    assertClose(invert(inv, m16()), [...m], 'the inverse round-trips');
    assert.deepEqual([...invert(new Float64Array(16), m16().fill(7))], [...m16()],
        'a singular matrix has no inverse, and reads as zeros');
    const projection = m16();
    frustum(projection, -1, 1, -1, 1, 1, 100);
    const back = invert(projection, m16());
    assertClose(multiply(projection, back, m16()), [...IDENTITY], 'a frustum is invertible');
});
