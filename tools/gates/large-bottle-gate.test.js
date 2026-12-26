#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wrongWith } from './large-bottle-gate.mjs';

test('a run is right that came to its end by translated code, none of it refused', ()=>{
    const ran = { program: 'a', gib: 6, code: 0, regions: 40, refused: [] };
    assert.equal(wrongWith(ran), null);
    assert.match(String(wrongWith({ ...ran, code: 3 })), /ended with 3/);
    assert.match(String(wrongWith({ ...ran, regions: 0 })), /nothing translated/);
    assert.match(String(wrongWith({ ...ran, refused: ['batch'] })), /refused: batch/);
    assert.equal(wrongWith({ program: 'a', gib: 6, error: 'TypeError: a BigInt' }),
        'TypeError: a BigInt');
});
