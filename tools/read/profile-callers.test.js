/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { callersOf } from './profile-callers.mjs';

test('a function\'s self time is told by its callers, a chain as deep as asked', ()=>{
    const frame = (/** @type {string} */ functionName)=>({ functionName, url: 'x/a.js',
        lineNumber: 0 });
    const profile = {
        nodes: [
            { id: 1, callFrame: frame('root'), children: [2, 3] },
            { id: 2, callFrame: frame('fence'), children: [4] },
            { id: 3, callFrame: frame('turn'), children: [5] },
            { id: 4, callFrame: frame('waitFor') },
            { id: 5, callFrame: frame('waitFor') },
        ],
        samples: [4, 4, 5, 1],
        timeDeltas: [0, 1000, 1000, 1000, 1000],
    };
    const { total, rows } = callersOf(profile, /^waitFor$/, 1);
    assert.equal(total, 4, 'each sample the time to the next');
    assert.deepEqual(rows, [['waitFor < fence a.js:1', 2], ['waitFor < turn a.js:1', 1]]);
});
