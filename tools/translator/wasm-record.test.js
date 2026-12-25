/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** wasm-record counts what a module has of each priced instruction, and makes one kind less. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Body, EMPTY, ModuleBuilder, ValType } from '../../modules/cork/src/wasm/encoder.js';
import { PRICES, count, lessOf, nothingCounted, priced, tell } from './wasm-record.mjs';

/** A function that calls itself, with two loops, an if and else, and a table of five targets. */
function sample(){
    const m = new ModuleBuilder();
    const b = new Body();
    b.loop(EMPTY).localGet(0).i32const(300).op(0x6a).localTee(0).brIf(0).end();
    b.loop(EMPTY).block(EMPTY).localGet(0).brTable([1, 0, 1, 0], 0).end().end();
    b.localGet(0).if(EMPTY).i32const(1).call(0).else().br(0).end();
    m.function(m.type({ params: [ValType.i32], results: [] }), [], b.toBytes(),
        { exportAs: 'f' });
    return m.toBytes();
}

test('each instruction is counted as often as it stands, a table with its targets', ()=>{
    const sum = count(nothingCounted(), sample());
    assert.deepEqual(sum.counts, { block: 1, loop: 2, if: 1, else: 1, br: 2, br_table: 1,
        // The last of the four is where the fallback goes, so it is not written.
        target: 4, call: 1, return_call: 0, global: 0 });
    assert.equal(sum.toFallback, 1);
    assert.equal(priced(sum).loop, 2 * PRICES.loop);
    assert.match(tell(sum), /1 modules, 1 functions/);
});

test('a module with a kind made less is as long, valid, and has none of it', ()=>{
    const wasm = sample();
    const kinds = /** @type {const} */ ([['loop', 2, 'loop'], ['br_if', 1, 'br'],
        ['target', 4, 'target'], ['i32.const', 1, null]]);
    for (const [kind, times, name] of kinds)
    {
        const less = lessOf(wasm, kind);
        assert.equal(less.times, times, kind);
        assert.equal(less.made.length, wasm.length, kind);
        assert.ok(WebAssembly.validate(less.made), kind);
        const left = count(nothingCounted(), less.made).counts;
        // The branch to the fallback stands in the table's place.
        assert.equal(name === null ? 0 : left[name], kind === 'br_if' ? 1 : 0, kind);
    }
});
