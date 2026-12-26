/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { StateValues } from './state-values.js';

/** @param {number[]} values @returns {import('./state.js').StateRecord} */
const recordOf = values=>({ kind: 'float', values });

/** Each way a record's values are written, of as many as it holds. */
const WRITERS = /** @type {[string, number, (s: StateValues, r: any, v: number[]) => void][]} */ ([
    ['list', 3, (s, r, v)=>s.list(r, [...v])],
    ['one', 1, (s, r, [a])=>s.one(r, a)],
    ['four', 4, (s, r, [a, b, c, d])=>s.four(r, a, b, c, d)],
    ['float', 1, (s, r, [a])=>s.float(r, a)],
    ['floats of two', 2, (s, r, [a, b])=>s.floats(r, 2, a, b)],
    ['floats of three', 3, (s, r, [a, b, c])=>s.floats(r, 3, a, b, c)],
    ['floats of four', 4, (s, r, [a, b, c, d])=>s.floats(r, 4, a, b, c, d)],
]);

for (const [name, length, write] of WRITERS)
{
    test(`${name}: a counted record's change raises the version, the value it had does not`, ()=>{
        for (let place = 0; place < length; place++)
        {
            const states = new StateValues();
            const record = recordOf(new Array(length).fill(0));
            const values = new Array(length).fill(0);
            write(states, record, values);
            values[place] = 5;
            write(states, record, values);
            assert.equal(states.version, 0, 'nobody keeps it');
            assert.equal(states.counted(record), record);
            write(states, record, values);
            assert.equal(states.version, 0, 'as it was');
            let version = 0;
            for (const next of [7, -0, 0, NaN, 0.25, 5])
            {
                values[place] = next;
                write(states, record, values);
                assert.equal(states.version, ++version, `${next} at ${place}`);
                assert.deepEqual([...record.values], values);
                write(states, record, values);
                assert.equal(states.version, version, `${next} at ${place} again`);
            }
        }
    });
}

test('a list handed over is replaced, never written; one written here is written in place', ()=>{
    const states = new StateValues();
    const given = [1, 2, 3, 4];
    const record = recordOf(given);
    states.four(record, 5, 6, 7, 8);
    assert.deepEqual(given, [1, 2, 3, 4]);
    const made = record.values;
    states.four(record, 9, 6, 7, 8);
    assert.equal(record.values, made);
});

test('a counted record\'s floats lent for writing count as changed', ()=>{
    const states = new StateValues();
    const record = recordOf([1, 2]);
    states.numbers(record, 2)[1] = 3;
    assert.deepEqual([...record.values], [1, 3]);
    states.counted(record);
    const before = states.version;
    states.numbers(record, 2)[1] = 4;
    assert.notEqual(states.version, before);
});

test('floats taken from a list are the record\'s own, and raise only where one is another', ()=>{
    const states = new StateValues();
    const record = states.counted({ values: [0, 0, 1], kind: 'float' });
    const from = [0.5, -0.25, NaN];
    const { version } = states;
    states.taken(record, 3, from);
    assert.equal(states.version, version + 1);
    from[0] = 9;
    assert.deepEqual([...record.values], [0.5, -0.25, NaN], 'copied');
    states.taken(record, 3, Float32Array.of(0.5, -0.25, NaN));
    assert.equal(states.version, version + 1, 'as it was');
    states.taken(record, 3, [0.5, -0.25, 0]);
    states.taken(record, 3, [0.5, -0.25, -0]);
    assert.equal(states.version, version + 3, 'a zero\'s sign is a change');
});
