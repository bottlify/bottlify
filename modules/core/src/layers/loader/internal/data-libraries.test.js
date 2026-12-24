/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createDataLibraries } from './data-libraries.js';

test('libraries loaded as data are counted, the most held at once and the largest named', ()=>{
    let now = 100;
    const account = createDataLibraries(()=>now);
    const letGo = account.mapped('small.dll', 0x1000);
    account.mapped('large.dll', 0x5000);
    now += 250;
    letGo();
    assert.deepEqual(account.figures(), { loaded: 2, bytes: 0x6000, held: 0x5000,
        mostHeld: 0x6000, largest: [{ name: 'large.dll', bytes: 0x5000, ms: null },
            { name: 'small.dll', bytes: 0x1000, ms: 250 }] });
    for (let at = 0; at < 40; at++)
    {
        account.mapped(`${at}.dll`, 0x2000 + at);
    }
    const { largest, loaded } = account.figures();
    assert.equal(loaded, 42);
    assert.deepEqual([largest.length, largest[0].name, largest[1].name],
        [16, 'large.dll', '39.dll']);
});
