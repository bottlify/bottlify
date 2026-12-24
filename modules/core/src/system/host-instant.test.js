/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hostInstant } from './host-instant.js';

test('an instant holds its reading until it is looked at again', ()=>{
    let ms = 5.25;
    const { at, look, machine } = hostInstant(()=>ms);
    assert.equal(machine, false);
    assert.equal(at[0], 5.25, 'read as it is made');
    ms = 9.5;
    assert.equal(at[0], 5.25);
    look();
    assert.equal(at[0], 9.5);
});

test('with no clock named it is the machine\'s', ()=>{
    const { at, look, machine } = hostInstant();
    assert.equal(machine, true);
    const before = performance.now();
    look();
    assert.ok(at[0] >= before && at[0] <= performance.now(), `${at[0]}`);
});
