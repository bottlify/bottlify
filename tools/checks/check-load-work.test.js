/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadWork } from './check-load-work.mjs';

const told = (/** @type {string} */ text)=>loadWork(text).map(one=>one.what);
const list = `[${'1, '.repeat(101)}]`;

test('what a module builds at its top is told by its name', ()=>{
    assert.deepEqual(told('const T = [];\nfor (const x of A) { T.push(x); }'),
        ['a loop: the module']);
    assert.deepEqual(told('function fill(){}\nfill();'), ['a call for its effect: fill']);
    assert.deepEqual(told('export const NAMES = Object.freeze([...ALL].sort());'),
        ['a sort: NAMES']);
    assert.deepEqual(told(`const M = new Map(${list});`), ['a large literal: M']);
    assert.deepEqual(told('const P = new Float64Array(64 * 32);'), ['a buffer: P']);
    assert.deepEqual(told('const Q = Float64Array.from({ length: 8207 }, f);'), ['a buffer: Q']);
});

test('what waits to be asked for is not, nor what is small', ()=>{
    assert.deepEqual(told(`const M = once(()=>new Map(${list}));`), []);
    assert.deepEqual(told(`function table(){ for (;;) {} return ${list}; }`), []);
    assert.deepEqual(told('const S = new Uint8Array(16); const F = Object.freeze({ a: 1 });'), []);
    assert.deepEqual(told('import { a } from "b"; class C { x = [1]; }'), []);
});
