/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stateWrites } from './check-gl-state-writes.mjs';

/** The numbers of the lines found. @param {string[]} lines */
const found = lines=>stateWrites(lines.join('\n')).map(line=>Number(line.split(':')[0]));

test('a state\'s value written in place or replaced is found, however it is reached', ()=>{
    assert.deepEqual(found([
        'record(GL.BLEND).values = [1];',
        'entry.values[0] = value;',
        'entry.values[k] += 1;',
        'record(query).values.fill(0);',
        'const modes = record(GL.POLYGON_MODE).values;',
        'if (front) { modes[0] = mode; }',
        'const mask = /** @type {any} */ (state.get(GL.COLOR_WRITEMASK)).values;',
        'mask.set([1, 1, 1, 1]);',
    ]), [1, 2, 3, 4, 6, 8]);
});

test('a value read, compared or named by another thing is not', ()=>{
    assert.deepEqual(found([
        'const on = record(cap).values[0] !== 0;',
        'if (entry.values[0] === value || entry.values.length <= 1) {}',
        'const { values } = saved; values[0] = 1;',
        'this.values = new Map(); this.values.set(base, value);',
        'function a(){ const box = record(GL.VIEWPORT).values; return box[0]; }',
        'function b(){ const box = []; box[0] = 1; }',
        '// entry.values = [1];',
        ' /* record(GL.BLEND).values[0] = 1; */',
        'states.one(record(GL.BLEND), 1);',
        'const next = entry.values.map(v=>v);',
    ]), []);
});
