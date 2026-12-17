/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HIGH_64, longMachine } from './long.mjs';

test('a misspelled machine option cannot silently select a different address space', ()=>{
    const options = { config: {}, obsolete: true };
    assert.throws(()=>longMachine(options), /obsolete/);
});

test('the fixture rejects an absent high bank before changing its low twin', ()=>{
    const m = longMachine({ space: HIGH_64 });
    const low = 0x300000;
    const high = HIGH_64 + low;
    m.setQuad(low, 0x1122334455667788n);
    assert.throws(()=>m.write(high, [0]), RangeError);
    assert.throws(()=>m.setQuad(high, 0n), RangeError);
    assert.throws(()=>m.read(high, 1), RangeError);
    assert.throws(()=>m.quad(high), RangeError);
    assert.equal(m.quad(low), 0x1122334455667788n);
});

test('the two banks of the same space stay separate at their ends', ()=>{
    const m = longMachine({ space: 2 ** 33 });
    const last = 0x400000 - 8;
    m.setQuad(last, 7n);
    m.setQuad(HIGH_64 + last, 11n);
    for (const address of [last, HIGH_64 + last])
    {
        assert.throws(()=>m.write(address + 7, [1, 2]), RangeError);
        assert.throws(()=>m.quad(address + 1), RangeError);
    }
    assert.equal(m.quad(last), 7n);
    assert.equal(m.quad(HIGH_64 + last), 11n);
});
