/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { functionReferences } from './calls.js';
import { Body, ModuleBuilder, ValType } from './encoder.js';
import { BATCHES, batchOf } from '../testing/image-batches.js';

/** A body's bytes with its final `end`. @param {Body} b */
const bytesOf = b=>{
    b.byte(0x0b);
    return b.buffer.slice(0, b.length);
};

test('the function indices a body names, past immediates that hold their bytes', ()=>{
    const b = new Body();
    // Immediates whose bytes look like a call: 0x10 and 0x12 inside constants and memargs.
    b.i32const(0x10).i64const(0x12n).drop().drop();
    b.call(300).returnCall(5);
    b.byte(0x28).u32(2).u32(0x10).drop();
    b.byte(0x44).byte(0x10).byte(0x12).byte(0x10).byte(0x12).byte(0).byte(0).byte(0).byte(0x10)
        .drop();
    b.simd(0x0c);
    for (let k = 0; k < 16; k++)
    {
        b.byte(0x10);
    }
    b.drop();
    b.block(ValType.i32).brTable([0x10, 0x12], 0x10).end();
    b.byte(0xd2).u32(70000).drop();
    b.byte(0xfe).u32(0x03).byte(0);
    b.byte(0xfc).u32(0x0a).byte(0).byte(0);
    b.simd(0x54).u32(0).u32(0x12).byte(0x10);
    const body = bytesOf(b);
    /** @type {number[]} */
    const found = [];
    assert.equal(functionReferences(body, found), 3);
    assert.deepEqual(found.filter((_, k)=>k % 3 === 2), [300, 5, 70000]);
    for (let k = 0; k < found.length; k += 3)
    {
        assert.ok([0x10, 0x12, 0xd2].includes(body[found[k] - 1]));
    }
    assert.deepEqual(found.filter((_, k)=>k % 3 === 1), [2, 1, 3]);
});

test('a body with an instruction it does not know is not walked', ()=>{
    /** @type {number[]} */
    const found = [];
    assert.equal(functionReferences(new Uint8Array([0x06, 0x40, 0x0b, 0x0b]), found), -1);
    assert.equal(functionReferences(new Uint8Array([0xfd, 0xff, 0x7f, 0x0b]), found), -1);
});

test('call positions follow a draft through inserted exits and index widths', ()=>{
    const m = new ModuleBuilder();
    let seed = 37;
    for (let run = 0; run < 64; run++)
    {
        const draft = m.draft(64);
        const cuts = [];
        /** @type {number[]} */
        const written = [];
        for (let i = 0; i < 32; i++)
        {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            draft.i32const(seed | 0).drop().call(seed % 256);
            cuts.push(draft.length);
            draft.returnCall(seed >>> 12);
            written.push(seed % 256, 4, 128, seed >>> 12);
        }
        const body = m.layout(draft);
        for (const cut of cuts)
        {
            body.span(draft, cut).call(4).returnCall(128);
        }
        m.finishLayout(draft, body);
        const index = m.function(0, [], body);
        /** @type {number[]} */
        const found = [];
        assert.equal(functionReferences(m.bodyOf(index), found), written.length);
        assert.deepEqual(found.filter((_, i)=>i % 3 === 2), written);
    }
});

test('a module notes its functions\' calls where a walk of their code finds them', t=>{
    const { toBytes } = ModuleBuilder.prototype;
    /** @type {number[]} */
    const found = [];
    let calls = 0;
    /** @this {ModuleBuilder} @param {number} before */
    function compared(before){
        for (let i = 0; i < this.defined; i++)
        {
            const { calls: from, called } = this.columns.functions[i];
            const count = functionReferences(this.bodyOf(this.importedFunctions + i), found);
            assert.deepEqual(this.calls.slice(from, from + called),
                Array.from({ length: count }, (_, k)=>found[3 * k]));
            calls += called;
        }
        return toBytes.call(this, before);
    }
    t.mock.method(ModuleBuilder.prototype, 'toBytes', compared);
    for (const { bits, name, place } of BATCHES)
    {
        batchOf(bits, name, place);
    }
    assert.ok(calls > 1000, `${calls} calls`);
});
