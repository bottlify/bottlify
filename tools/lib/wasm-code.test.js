/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesByKind, instructionsOf, runsOf } from './wasm-code.mjs';

// Two i32 locals; local.get 0; i32.const 300; i32.add; local.set 1; block; local.get 1; br_if 0;
// i32.const 0; i32.load offset=4; drop; end; return; end
const BODY = Uint8Array.of(1, 2, 0x7f, 0x20, 0, 0x41, 0xac, 2, 0x6a, 0x21, 1, 0x02, 0x40, 0x20,
    1, 0x0d, 0, 0x41, 0, 0x28, 2, 4, 0x1a, 0x0b, 0x0f, 0x0b);

test('a body is read instruction by instruction, to its end', ()=>{
    const all = [...instructionsOf(BODY)];
    assert.deepEqual(all.map(({ op })=>op), [0x20, 0x41, 0x6a, 0x21, 0x02, 0x20, 0x0d, 0x41, 0x28,
        0x1a, 0x0b, 0x0f, 0x0b]);
    assert.equal(all[12].end, BODY.length);
    // A local's index and a constant are no part of an instruction's shape.
    assert.equal(all[0].shape, all[5].shape);
    assert.equal(all[1].shape, all[7].shape);
    const kinds = bytesByKind(BODY);
    assert.deepEqual([kinds.locals, kinds.constants, kinds.loads, kinds.integer], [6, 5, 3, 1]);
    assert.throws(()=>[...instructionsOf(Uint8Array.of(0, 0xff, 0x0b))], /not known/);
});

test('a run is one a function could be: its blocks whole, and no way out of it', ()=>{
    const { runs, count } = runsOf(BODY, 4);
    assert.equal(count, 13);
    // The first four; none that begins in the block or takes its start without its end.
    assert.deepEqual(runs.map(({ first, bytes })=>[first, bytes]), [[0, 8]]);
    assert.deepEqual(runsOf(BODY, 7).runs.map(({ first })=>first), [4]);
});
