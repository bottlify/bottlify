/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStanding } from './standing.js';

test('what is told while it is made is run in its order as it stands, then what comes after',
    async()=>{
        const standing = createStanding();
        /** @type {string[]} */
        const seen = [];
        /** @type {(key: string) => any} */
        const press = standing.told((/** @type {string} */ key)=>{
            seen.push(key);
            // What a handler's own work lets in is told after what waits already.
            return key === 'a' ? press('late') : key.toUpperCase();
        });
        const answers = [press('a'), press('b'), press('c')];
        assert.deepEqual(seen, [], 'nothing before it stands');
        standing.stands();
        assert.deepEqual(seen, ['a', 'b', 'c', 'late']);
        assert.equal(press('d'), 'D', 'at once, and answered as called');
        assert.deepEqual(await Promise.all(answers), ['LATE', 'B', 'C']);
    });

test('a call kept that fails fails its own caller, and those after it are run', async()=>{
    const standing = createStanding();
    const seen = /** @type {number[]} */ ([]);
    const call = standing.told((/** @type {number} */ n)=>{
        if (n === 1)
        {
            throw new Error('refused');
        }
        seen.push(n);
    });
    const [failing] = [call(1), call(2)];
    standing.stands();
    await assert.rejects(Promise.resolve(failing), /refused/);
    assert.deepEqual(seen, [2]);
});

test('once gone nothing is run, and what was kept for one never made is let go', async()=>{
    const standing = createStanding();
    let ran = 0;
    const call = standing.told(()=>++ran);
    const kept = call();
    standing.gone();
    assert.equal(await kept, undefined);
    assert.equal(call(), undefined);
    assert.equal(ran, 0);
});
