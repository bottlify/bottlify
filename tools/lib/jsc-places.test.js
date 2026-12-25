/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { countedPlaces } from './jsc-places.mjs';

/** What a body's places made as it ran, by kind. @param {string} text */
async function madeBy(text){
    let counters = 0;
    const { code, places } = countedPlaces(text, { counters: 'C', next: ()=>counters++ });
    const C = new Float64Array(counters);
    const module = { exports: /** @type {any} */ ({}) };
    new Function('C', 'module', code.replace(/export const run/, 'module.exports.run'))(C, module);
    const answer = await module.exports.run();
    /** @type {Record<string, number>} */
    const made = {};
    for (const { kind, counter } of places)
    {
        made[kind] = (made[kind] ?? 0) + C[counter];
    }
    return { answer, places, made: Object.fromEntries(Object.entries(made).filter(one=>one[1])) };
}

test('a scope is counted at each call, its closure reached or not, and two for parameters and'
    + ' constants', async()=>{
    const { answer, made, places } = await madeBy(`export const run = ()=>{
            const one = (a, b)=>{ if (a < 0) { return ()=>b; } return a; };
            const two = (a, b)=>{ const c = a + b; if (a < 0) { return ()=>c + b; } return c; };
            const none = (a)=>{ if (a < 0) { const c = a; return ()=>c; } return a; };
            let sum = 0;
            for (let i = 0; i < 10; i++) { sum += one(i, 1) + two(i, 1) + none(i); }
            return sum;
        };`);
    assert.equal(answer, 45 + 55 + 45, 'and the code answers as it did');
    assert.deepEqual(made, { JSLexicalEnvironment: 30, Function: 3 });
    assert.deepEqual(places.filter(one=>one.kind === 'JSLexicalEnvironment')
        .map(({ line, name })=>[line, name]), [[2, 'one {b}'], [3, 'two {b}'],
        [3, 'two {c}'], [4, 'none block {c}']]);
});

test('arrays, objects, views and expression bodies are counted where they stand', async()=>{
    const { answer, made } = await madeBy(`export const run = ()=>{
        const bytes = new Uint8Array(8);
        const twice = list=>list.map(one=>({ one }));
        for (const at of [1, 2]) { bytes.subarray(at); }
        return twice([3]).length;
    };`);
    assert.equal(answer, 1);
    assert.deepEqual(made, { Uint8Array: 3, Array: 3, Object: 1, Function: 2 });
});
