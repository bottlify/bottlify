/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { settledAfter } from './shadow.js';
import { bytesMadeIn } from '../opengl/allocation-by-file.fixture.js';

/** A shadow that writes down what it is told, or keeps silent. @param {string[]} [said] */
const shadowOf = said=>({
    /** @param {string} [why] */
    sync: why=>void said?.push(`sync ${why}`),
    settled: ()=>void said?.push('settled'),
});

test('an answer is reported after the mirror is current, one at once and one still to come',
    async()=>{
        for (const later of [false, true])
        {
            /** @type {string[]} */
            const said = [];
            const answer = settledAfter(shadowOf(said), (_, args)=>{
                said.push(`call ${args}`);
                return later ? Promise.resolve(7) : 7;
            }, {}, [1, 2], (value, args)=>void said.push(`report ${value} ${args}`), 'Draw');
            assert.equal(answer instanceof Promise, later);
            assert.equal(await answer, 7);
            assert.deepEqual(said, ['sync Draw', 'call 1,2', 'settled', 'report 7 1,2']);
        }
    });

test('a call answered at once makes no garbage on its way', async()=>{
    const shadow = shadowOf();
    const args = [1, 2];
    const device = {};
    let reported = 0;
    const method = ()=>0;
    const report = ()=>void reported++;
    const calls = ()=>{
        for (let k = 0; k < 2000; k++)
        {
            settledAfter(shadow, method, device, args, report, 'Draw');
        }
    };
    calls();
    const made = await bytesMadeIn('/seam/shadow.js', calls, { named: ['settledAfter'] });
    assert.ok(made < 2000, `${made} bytes in 2000 calls`);
    assert.ok(reported >= 4000);
});
