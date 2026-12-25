/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { erf, erfc, lgamma, nextToward, remainderOf, scaled, tgamma } from './c99-math.js';

/** Within so many units of the last place, or of one for a value below it. */
const near = (/** @type {number} */ got, /** @type {number} */ want, /** @type {string} */ what,
    least = 0)=>assert.ok(Math.abs(got - want) <= 24 * 2 ** -53 * Math.max(Math.abs(want), least),
    `${what}: ${got}, not ${want}`);

test('the error functions hold their digits near nothing and in the tail', ()=>{
    // x, erf, erfc: as CPython's math module answers.
    for (const [x, one, other] of [[0.3, 0.3286267594591274, 0.6713732405408726],
        [0.7, 0.6778011938374184, 0.32219880616258156],
        [1.5, 0.9661051464753108, 0.033894853524689274],
        [3, 0.9999779095030014, 2.2090496998585438e-05],
        [5, 0.9999999999984626, 1.5374597944280351e-12], [10, 1, 2.088487583762545e-45],
        [-0.4, -0.42839235504666845, 1.4283923550466684]])
    {
        near(erf(x), one, `erf(${x})`);
        near(erfc(x), other, `erfc(${x})`);
    }
    assert.ok(Object.is(erf(-0), -0));
    assert.deepEqual([erf(Infinity), erf(-Infinity), erfc(Infinity), erfc(-Infinity)],
        [1, -1, 0, 2]);
});

test('gamma is a factorial, a reflection below zero, and has its poles', ()=>{
    for (const [x, gamma, log] of [[0.1, 9.513507698668732, 2.2527126517342055],
        [0.5, 1.7724538509055159, 0.5723649429247004],
        [1.8, 0.9313837709802428, -0.07108387291437257],
        [30.25, 2.0628053137753476e+31, 72.104204742008],
        [170.5, 5.56209241456e+305, 704.0044277342047],
        [-3.7, 0.25164399590242265, -1.3797399049658248],
        [-20.25, -8.569032663885126e-19, -41.60096191534052]])
    {
        near(tgamma(x), gamma, `tgamma(${x})`);
        near(lgamma(x), log, `lgamma(${x})`, 1);
    }
    assert.deepEqual([1, 2, 5, 11].map(tgamma), [1, 1, 24, 3628800]);
    assert.deepEqual([0, -0, 172, Infinity, -1e-310].map(tgamma),
        [Infinity, -Infinity, Infinity, Infinity, -Infinity]);
    assert.ok([-1, -Infinity, NaN].every(x=>Number.isNaN(tgamma(x))));
    assert.deepEqual([0, -3, -Infinity].map(lgamma), [Infinity, Infinity, Infinity]);
});

test('a remainder is by the nearest quotient, the even of two, and its low bits are told', ()=>{
    /** @type {[number, number, number, number][]} */
    const cases = [[3, 2, -1, 2], [1, 2, 1, 0], [5, 2, 1, 2], [7, 2, -1, 4], [-7, 2, 1, -4],
        [10.5, 3, -1.5, 4], [1, 1, 0, 1], [42, Infinity, 42, 0], [1e308, 1.5e308, -5e307, 1],
        [5e-324, 1e-323, 5e-324, 0]];
    for (const [x, y, value, quotient] of cases)
    {
        assert.deepEqual(remainderOf(x, y), { value, quotient }, `${x} by ${y}`);
    }
    assert.ok(Object.is(remainderOf(-4, 2).value, -0));
    assert.ok([[1, 0], [Infinity, 2], [NaN, 1], [1, NaN]]
        .every(([x, y])=>Number.isNaN(remainderOf(x, y).value)));
});

test('scaling rounds once, into the subnormals too, and a step is to the very next number', ()=>{
    assert.equal(scaled(1.75, -1074), 1.75 * 2 ** -1074);
    // Halfway once rounded to a subnormal of one more bit: twice rounded, it would be 4.
    assert.equal(scaled(3 + 2 ** -50, -1074), 3 * 2 ** -1074);
    assert.deepEqual([scaled(5e-324, 1074), scaled(-1, 1024), scaled(1, 1e9), scaled(1, -1e9)],
        [1, -Infinity, Infinity, 0]);
    assert.deepEqual([nextToward(1, 2, false), nextToward(1, 0, false), nextToward(0, -1, false),
        nextToward(-1, 0, false), nextToward(Number.MAX_VALUE, Infinity, false)],
    [1 + 2 ** -52, 1 - 2 ** -53, -5e-324, -1 + 2 ** -53, Infinity]);
    assert.deepEqual([nextToward(1, 1 + 2 ** -52, true), nextToward(0, 1, true)],
        [1 + 2 ** -23, 2 ** -149]);
});
