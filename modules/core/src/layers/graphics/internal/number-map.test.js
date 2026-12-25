/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NumberMap } from './number-map.js';

test('every call answers as a Map of the same calls, a walk that deletes as it goes among them',
    ()=>{
    /** @type {NumberMap<any>} */
        const own = new NumberMap();
        /** @type {Map<number, any>} */
        const model = new Map();
        let state = 7;
        const below = (/** @type {number} */ n)=>(state = Math.imul(state, 1103515245) + 12345
        & 0x7fffffff) % n;
        for (let step = 0; step < 5000; step++)
        {
            const key = below(7) * 32 + below(3);
            const what = below(10);
            if (what < 5)
            {
                const rects = below(3) ? [{ x: step, y: 0, width: 1, height: 1 }] : null;
                own.set(key, rects);
                model.set(key, rects);
            }
            else if (what < 8)
            {
                assert.equal(own.delete(key), model.delete(key));
            }
            else if (what === 8 && below(20) === 0)
            {
                own.clear();
                model.clear();
            }
            else
            {
            /** @type {[number, any][]} */
                const told = [];
                /** @type {[number, any][]} */
                const expected = [];
                const each = (/** @type {typeof own | typeof model} */ of, /** @type {any[]} */ into)=>
                    of.forEach((/** @type {any} */ rects, /** @type {number} */ at)=>{
                        into.push([at, rects]);
                        at % 3 === 1 && of.delete(at);
                    });
                each(own, told);
                each(model, expected);
                assert.deepEqual(told, expected);
            }
            assert.deepEqual([own.size, own.has(key), own.get(key), own.keys(), own.values(),
                [...own]],
                [model.size, model.has(key), model.get(key), [...model.keys()], [...model.values()],
                    [...model]]);
        }
    });

test('a map made of another has its pairs, and its list keeps its room', ()=>{
    const first = new NumberMap([[3, 'a'], [1, 'b']]);
    const second = new NumberMap(first);
    assert.deepEqual([...second], [[3, 'a'], [1, 'b']]);
    const { pairs } = first;
    first.clear();
    first.set(7, 'c');
    assert.equal(first.pairs, pairs);
    assert.deepEqual([...second], [[3, 'a'], [1, 'b']]);
    assert.ok(!pairs.includes('b'), 'nothing kept of what went');
});
