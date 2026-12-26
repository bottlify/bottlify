/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeModules, heldByAll, heldOf } from './wasm-modules.mjs';

/** @param {[string, number, number][]} alive @param {number} [unsized] */
const told = (alive, unsized = 0)=>({ modules: alive.length + unsized, instances: 1, made: 2,
    came: 1, unsized, alive });

test('bytes are of each object a thread holds, and of all threads each module once', ()=>{
    const one = told([['a.0', 1 << 20, 2], ['a.1', 1 << 20, 1]], 1);
    assert.deepEqual(heldOf(one), { modules: 3, instances: 1, bytes: 3 << 20, unsized: 1 });
    assert.deepEqual(heldByAll([one, told([['a.1', 1 << 20, 1], ['b.0', 1 << 20, 1]])]),
        { modules: 3, bytes: 3 << 20 });
});

test('what was not measured is said, never as none', ()=>{
    const held = heldOf(told([['a.0', 1 << 20, 1]]));
    const row = { made: 2, came: 1 };
    const lines = describeModules({ privateBefore: 300 << 20, privateAfter: null,
        before: { modules: 1, bytes: 1 << 20 }, after: { modules: 1, bytes: 1 << 20 }, threads: [
            { ...row, thread: 'a', before: held, after: held,
                walked: { modules: 1, instances: 1 } },
            { ...row, thread: 'b', before: held, after: null, walked: null, why: 'it ended' },
            { ...row, thread: 'c', before: null, after: null, walked: null, why: 'no probe' },
            { ...row, thread: 'd', before: held, after: held,
                walked: { modules: 9, instances: 1 } }] });
    assert.match(lines[0], /machine code: not measured/);
    assert.match(lines[1], /a: 1 modules, 1\.0 MB of wasm, 1 instances \| 1 modules/);
    assert.match(lines[2], /\| not measured \(it ended\)/);
    assert.match(lines[3], /c: not measured \(no probe\)/);
    assert.match(lines[5], /browser's own count 9 modules/);
    assert.match(lines[6], /1 modules, 1\.0 MB of wasm \| .*less 2 threads not measured/);
    assert.match(lines[7], /300 MB \| not measured/);
    assert.match(describeModules(undefined)[0], /not measured \(--modules\)/);
});
