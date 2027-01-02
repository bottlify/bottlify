/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What ID3DXConstantTable's setters leave in the registers, as Windows' D3DX does (the tables of
 * Wine's d3dx9 shader test say it): elements given whole, each shape's own order, and the
 * conversions between kinds of numbers and kinds of registers.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CLASS, SET, TYPE, elementOf, laidOut, registerWords } from './constant-layout.js';
import { bitsFloat, floatBits } from '../../../system/floats.js';

/**
 * @param {number} cls @param {number} rows @param {number} columns
 * @param {Partial<import('./constants.js').Constant>} [more]
 * @returns {import('./constants.js').Constant}
 */
const type = (cls, rows, columns, more = {})=>({ name: 'c', nameAt: 0, set: SET.FLOAT4, index: 0,
    count: 0, cls, type: TYPE.FLOAT, rows, columns, elements: 1, members: [], defaultAt: 0,
    ...more });
/** Over registers from `index`, all it takes or `count`. */
const at = (/** @type {import('./constants.js').Constant} */ one, index = 0, count = 1000)=>
    laidOut(one, index, index + count, 0);

/** Floats, 1 and up, in rows of four. */
const floats = (/** @type {'numbers' | 'vectors' | 'matrices'} */ shape,
    /** @type {number} */ count, more = {})=>({ shape, count, kind: TYPE.FLOAT,
    word: (/** @type {number} */ row, /** @type {number} */ column)=>
        floatBits(row * 4 + column + 1), ...more });
/** @param {Uint32Array | null} words */
const read = words=>words && [...words].map(bitsFloat);

const VECTOR3 = type(CLASS.VECTOR, 1, 3, { elements: 2 });
const ROWS = type(CLASS.MATRIX_ROWS, 3, 2, { elements: 2 });
const COLUMNS = type(CLASS.MATRIX_COLUMNS, 3, 2);

test('a constant takes whole elements, and none of what is short of one', ()=>{
    const words = (/** @type {number} */ count)=>read(registerWords(at(VECTOR3),
        floats('numbers', count)));
    assert.equal(words(2), null);
    assert.deepEqual(words(5), [1, 2, 3, 0]);
    assert.deepEqual(words(6), [1, 2, 3, 0, 4, 5, 6, 0]);
    assert.deepEqual(words(40), [1, 2, 3, 0, 4, 5, 6, 0], 'no more than it has');
    assert.equal(registerWords(at(type(CLASS.MATRIX_ROWS, 4, 4)), floats('numbers', 1)), null,
        'a number given to a matrix');
});

test('a vector is a register of a vector or a matrix, and four numbers of an array', ()=>{
    assert.deepEqual(read(registerWords(at(VECTOR3), floats('vectors', 2))),
        [1, 2, 3, 0, 5, 6, 7, 0]);
    assert.deepEqual(read(registerWords(at(type(CLASS.SCALAR, 1, 1, { elements: 3 })),
        floats('vectors', 1))), [1, 0, 0, 0, 2, 0, 0, 0, 3, 0, 0, 0]);
    assert.equal(registerWords(at(ROWS), floats('vectors', 2)), null, 'three rows, two given');
    assert.deepEqual(read(registerWords(at(ROWS), floats('vectors', 6))),
        [1, 2, 0, 0, 5, 6, 0, 0, 9, 10, 0, 0, 13, 14, 0, 0, 17, 18, 0, 0, 21, 22, 0, 0]);
    assert.deepEqual(read(registerWords(at(COLUMNS), floats('vectors', 2))),
        [1, 5, 9, 0, 2, 6, 10, 0], 'a register a column, two of them');
});

test('a matrix is an element of matrices, and four vectors of an array of them', ()=>{
    assert.deepEqual(read(registerWords(at(ROWS), floats('matrices', 2)))?.slice(8),
        [9, 10, 0, 0, 17, 18, 0, 0, 21, 22, 0, 0, 25, 26, 0, 0]);
    assert.deepEqual(read(registerWords(at({ ...VECTOR3, elements: 10 }), floats('matrices', 2)))
        ?.length, 32);
    assert.deepEqual(read(registerWords(at(type(CLASS.MATRIX_COLUMNS, 4, 4), 0, 2),
        floats('matrices', 1))), [1, 5, 9, 13, 2, 6, 10, 14], 'given two registers of its four');
});

test('numbers become what their registers and their type hold', ()=>{
    const scalar = (/** @type {number} */ set, /** @type {number} */ kind)=>
        at(type(CLASS.SCALAR, 1, 1, { set, type: kind }));
    const one = (/** @type {import('./constants.js').Constant} */ constant,
        /** @type {number | null} */ kind, /** @type {number} */ word)=>[...registerWords(constant,
        { shape: 'numbers', count: 1, kind, word: ()=>word }) ?? []];
    const [half, two] = [0x40200000, 0x40000000];
    assert.deepEqual(one(scalar(SET.FLOAT4, TYPE.FLOAT), TYPE.FLOAT, 0x7f800001),
        [0x7f800001, 0, 0, 0], 'a float is copied by its bits');
    assert.deepEqual(one(scalar(SET.FLOAT4, TYPE.INT), TYPE.FLOAT, half), [two, 0, 0, 0]);
    assert.deepEqual(one(scalar(SET.FLOAT4, TYPE.BOOL), TYPE.FLOAT, half), [0x3f800000, 0, 0, 0]);
    assert.deepEqual(one(scalar(SET.FLOAT4, TYPE.FLOAT), TYPE.INT, -2 >>> 0),
        [0xc0000000, 0, 0, 0]);
    assert.deepEqual(one(scalar(SET.FLOAT4, TYPE.FLOAT), TYPE.BOOL, 9), [0x3f800000, 0, 0, 0]);
    assert.deepEqual(one(scalar(SET.INT4, TYPE.INT), TYPE.FLOAT, half), [2, 0, 1, 0],
        'a loop\'s count, its start and its step');
    assert.deepEqual(one(scalar(SET.INT4, TYPE.INT), TYPE.BOOL, 9), [1, 0, 1, 0]);
    assert.deepEqual(one(scalar(SET.BOOL, TYPE.BOOL), TYPE.BOOL, 9), [9]);
    assert.deepEqual(one(scalar(SET.BOOL, TYPE.BOOL), TYPE.INT, 9), [1]);
    assert.deepEqual(one(scalar(SET.FLOAT4, TYPE.INT), null, 3), [0x40400000, 0, 0, 0],
        'SetValue\'s are of the constant\'s own kind');
    assert.deepEqual([...registerWords(at({ ...COLUMNS, set: SET.BOOL, type: TYPE.BOOL }), {
        ...floats('numbers', 6), kind: null, word: (row, column)=>row * 4 + column }) ?? []],
    [0, 2, 4, 1, 3, 5], 'a boolean a register, in the class\'s order');
});

/** { float f; float3 v; } */
const STRUCT = type(CLASS.STRUCT, 1, 4, { elements: 2, type: 0,
    members: [type(CLASS.SCALAR, 1, 1), type(CLASS.VECTOR, 1, 3)] });

test('a structure takes its numbers in order; of an array of them the last stays, in the'
    + ' first\'s place', ()=>{
    const words = (/** @type {any} */ given)=>read(registerWords(at(STRUCT), given));
    assert.equal(words(floats('numbers', 3)), null);
    assert.deepEqual(words(floats('numbers', 7)), [1, 0, 0, 0, 2, 3, 4, 0]);
    assert.deepEqual(words(floats('numbers', 8)), [5, 0, 0, 0, 6, 7, 8, 0]);
    assert.deepEqual(words(floats('vectors', 1)), [1, 0, 0, 0, 2, 3, 4, 0]);
    const one = at({ ...STRUCT, elements: 1 });
    assert.deepEqual(read(registerWords(one, floats('matrices', 1, { firstOnly: true }))),
        [1, 0, 0, 0, 0, 0, 0, 0]);
    const flags = at({ ...STRUCT, elements: 1, set: SET.BOOL, members: STRUCT.members.map(member=>
        ({ ...member, set: SET.BOOL, type: TYPE.BOOL })) });
    assert.deepEqual([...registerWords(flags, floats('matrices', 1, { firstOnly: true })) ?? []],
        [1, 1, 1, 1], 'boolean registers find every one');
});

test('elements and members lie one after another, and past the last register with none', ()=>{
    const array = laidOut(STRUCT, 10, 13, 0x100);
    const [first, second] = [0, 1].map(i=>/** @type {any} */ (elementOf(array, i)));
    const where = (/** @type {any} */ one)=>[one.index, one.count, one.defaultAt];
    assert.deepEqual([where(first), where(second)], [[10, 2, 0x100], [12, 1, 0x120]]);
    assert.deepEqual(second.members.map(where), [[12, 1, 0x120], [13, 0, 0x130]]);
    assert.equal(elementOf(array, 2), null);
    assert.equal(elementOf(array, 1), second, 'made once');
    assert.equal(elementOf(second, 0), second, 'an element of no array is itself');
    assert.equal(registerWords(second.members[1], floats('numbers', 3)), null);
});
