/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ArrayRecord } from '../opengl/arrays.js';
import { GL } from '../opengl/constants.js';
import { StateValues } from '../opengl/state-values.js';
import { Mark } from './mark.js';

test('a mark goes round past 32 bits, and differs all the same', ()=>{
    const mark = new Mark();
    mark.version = 2 ** 31 - 1;
    const array = new ArrayRecord(mark, 4, GL.FLOAT);
    array.stride = 32;
    assert.equal(mark.version, -(2 ** 31));
    array.stride = 32;
    assert.equal(mark.version, -(2 ** 31), 'the value it had raises nothing');
    array.buffer = 7;
    assert.equal(mark.version, 1 - 2 ** 31);

    const states = new StateValues();
    states.version = -1;
    const record = /** @type {any} */ ({ kind: 'int', values: [1] });
    states.one(states.counted(record), 2);
    assert.equal(states.version, 0);
});
