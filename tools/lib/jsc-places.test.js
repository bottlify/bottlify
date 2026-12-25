/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { ITERATOR, countLists, countedPlaces } from './jsc-places.mjs';

/** What a body's places made as it ran, by kind. @param {string} text */
async function madeBy(text){
    let counters = 0;
    const { code, places } = countedPlaces(text, { counters: 'C', next: ()=>counters++ });
    const C = countLists(new Float64Array(counters));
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
        const text = 'a string has a slice too'.slice(2).concat('!');
        return twice([3]).length + text.length - 23;
    };`);
    assert.equal(answer, 1);
    assert.deepEqual(made, { Uint8Array: 3, Array: 3, Object: 1, Function: 2, [ITERATOR]: 1 });
});

test('what is not reached is not counted: past a return, in a condition, after ??=', async()=>{
    const { answer, made } = await madeBy(`export const run = ()=>{
        const kept = {};
        const tag = (parts, one)=>parts[0] + one;
        const one = (a, list)=>{
            kept.first ??= [a];
            const long = a > 7 ? { a } : null;
            if (a < 9) { return tag\`k\${a}\` + (list?.slice(1).map(b=>b).length ?? 0); }
            const late = ()=>a;
            return [late(), long];
        };
        let said = '';
        for (let i = 0; i < 9; i++) { said += one(i, i === 0 ? [1, 2] : null); }
        return said + one(9, null)[0] + one.name;
    };`);
    assert.equal(answer, 'k01k10k20k30k40k50k60k70k809one');
    // The lists: kept, the one handed over, [late(), long], and the chain's two at nine blocks.
    // The functions: tag, one, late, the chain's. The scopes: ten of `one`, and `run`'s for kept.
    assert.deepEqual(made, { Object: 2 + 1, Array: 3 + 2 * 9, Function: 4, string: 9,
        JSLexicalEnvironment: 11 });
});

test('a list gone over by an iterator is told apart, as Bun makes none', async()=>{
    const { answer, made } = await madeBy(`export const run = ()=>{
        const add = ([x, y])=>x + y;
        const both = Object.freeze([1, 2]);
        const [first] = both;
        let sum = first;
        for (const one of both) { sum += one; }
        const none = list=>{ if (sum > 0) { return 0; } for (const one of list) { sum++; } };
        const pairs = [[1, 2], [3, 4], [5, 6]];
        for (const [left, right] of pairs) { sum += { left }.left - right + 1; }
        return sum + add(both) + add(both) + (none(both) ?? 0);
    };`);
    assert.equal(answer, 10);
    // Two calls that take a list apart, one declaration, two loops, three turns of the second.
    assert.deepEqual(made, { Array: 5, Function: 2, Object: 3, [ITERATOR]: 8,
        JSLexicalEnvironment: 1 });
});

test('a bigint is counted where the text says it is one', async()=>{
    const { answer, made } = await madeBy(`export const run = ()=>{
        const low = BigInt(7);
        const both = (low & 0xffn) << 32n;
        return Number(BigInt.asUintN(64, both)) + 1 * 2;
    };`);
    assert.equal(answer, 7 * 2 ** 32 + 2);
    assert.deepEqual(made, { BigInt: 4 });
});
