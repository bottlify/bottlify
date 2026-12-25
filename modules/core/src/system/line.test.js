/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { random } from '../../scripts/guest-code/equivalence.mjs';
import { bytesPerCall } from '../../../../tools/fixtures/allocation.mjs';
import { Line } from './line.js';
import { uncompiled } from './uncompiled.fixture.js';

test('a line answers as an array does, whatever is done to it', ()=>{
    for (let seed = 1; seed <= 20; seed++)
    {
        const next = random(seed);
        const line = new Line();
        /** @type {number[]} */
        const array = [];
        for (let step = 0; step < 2000; step++)
        {
            const value = next() % 1000;
            // Filling for a while, then emptying: it grows, and goes round its places.
            const does = next() % 100 < (step % 200 < 100 ? 60 : 30) ? 'push'
                : next() % 2 ? 'pop' : 'shift';
            const [mine, theirs] = does === 'push' ? [line.push(value), void array.push(value)]
                : [line[does](), array[does]()];
            assert.equal(mine, theirs, `seed ${seed}, step ${step}: ${does}`);
            assert.equal(line.length, array.length);
            const at = next() % 9 - 4;
            assert.equal(line.at(at), array.at(at), `at ${at} of ${array.length}`);
        }
        assert.deepEqual(line.list(), array);
        for (let round = 0; round < 50; round++)
        {
            line.push(round);
            array.push(round);
            const from = next() % array.length;
            const count = next() % (array.length - from + 1);
            line.drop(from, count);
            array.splice(from, count);
            assert.deepEqual(line.list(), array, `${count} from ${from}`);
        }
        assert.equal(line.places.filter(place=>place !== undefined).length, array.length,
            'what was taken out is not held');
    }
});

test('a line that empties at every use makes nothing', async t=>{
    uncompiled(t);
    const line = new Line();
    const record = {};
    const made = async(/** @type {() => void} */ work)=>bytesPerCall(work, { calls: 10_000 });
    assert.ok(await made(()=>{
        line.push(record);
        line.pop();
        line.push(record);
        line.shift();
    }) < 4);
    /** @type {{}[]} */
    const array = [];
    assert.ok(await made(()=>{
        array.push(record);
        array.pop();
    }) > 100, 'as an array does: the reason there is this');
});
