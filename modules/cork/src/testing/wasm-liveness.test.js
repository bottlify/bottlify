/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Body, ModuleBuilder, ValType } from '../wasm/encoder.js';
import { readAfterMarksIn } from './wasm-liveness.js';

const MARK = 0x6b5b1e57;
const LOCAL = 1;

/** How many marks' local is read before a write. @param {(b: Body) => void} write */
function live(write){
    const m = new ModuleBuilder();
    const type = m.type({ params: [ValType.i32], results: [] });
    const b = new Body();
    write(b);
    m.function(type, [ValType.i32], b, { exportAs: 'f' });
    const wasm = m.toBytes();
    assert.ok(WebAssembly.validate(wasm));
    const { marks, read } = readAfterMarksIn(wasm, MARK);
    assert.ok(marks.length > 0);
    assert.ok(read.every(one=>one.local === LOCAL));
    return read.length;
}

/** @param {Body} b */
const mark = b=>b.i32const(MARK).drop().i32const(LOCAL).drop();
/** @param {Body} b */
const read = b=>b.localGet(LOCAL).drop();
/** @param {Body} b */
const write = b=>b.i32const(0).localSet(LOCAL);

test('a read before the next write is found, one after it is not', ()=>{
    assert.equal(live(b=>read(mark(b))), 1);
    assert.equal(live(b=>read(write(mark(b)))), 0);
    assert.equal(live(b=>mark(read(b))), 0, 'a read before the mark is of an older value');
    assert.equal(live(b=>read(mark(b).i32const(0).localTee(LOCAL).drop())), 0);
});

test('a read on one way alone is found: an arm of an if, past a br_if, a br_table\'s case', ()=>{
    assert.equal(live(b=>read(write(mark(b).localGet(0).if()).end())), 1, 'no else: the way by');
    assert.equal(live(b=>read(write(write(mark(b).localGet(0).if()).else()).end())), 0);
    assert.equal(live(b=>write(read(write(mark(b).localGet(0).if()).else()).end())), 1);
    assert.equal(live(b=>read(write(mark(b.block()).localGet(0).brIf(0)).end())), 1);
    assert.equal(live(b=>read(write(mark(b.block().block()).localGet(0).brTable([1], 1)).end())
        .end()), 0, 'no case comes to the read');
    assert.equal(live(b=>read(write(mark(b.block().block()).localGet(0).brTable([1, 0], 1)).end())
        .end()), 1, 'one case does');
});

test('a read a loop comes back to is found, through a loop around it too', ()=>{
    assert.equal(live(b=>mark(read(b.loop())).localGet(0).brIf(0).end()), 1);
    assert.equal(live(b=>mark(read(write(b.loop()))).localGet(0).brIf(0).end()), 0);
    assert.equal(live(b=>mark(read(b.loop()).loop()).localGet(0).brIf(0).localGet(0).brIf(1)
        .end().end()), 1);
});

test('a branch to a dispatch goes on by the case its label names, by any where it is not known',
    ()=>{
        /**
         * loop: case 0 reads the local, case 1 leaves; then the mark and a jump back.
         * @param {(b: Body) => Body} label  puts the label in local 0
         * @param {number[]} [before]  what the table has before the two, for the fallback
         */
        const dispatch = (label, before = [])=>live(b=>{
            b.block().loop().block().block().block().localGet(0).brTable([...before, 0, 1], 2);
            read(b.end()).br(3);
            b.end().br(2);
            label(mark(b.end())).br(0);
            b.end().end();
        });
        assert.equal(dispatch(b=>b.i32const(0).localSet(0)), 1);
        assert.equal(dispatch(b=>b.i32const(1).localSet(0)), 0);
        assert.equal(dispatch(b=>b.i32const(7).localSet(0)), 0, 'past the table, the last');
        assert.equal(dispatch(b=>b.localGet(0).localSet(0)), 1, 'not known: any case');
        assert.equal(dispatch(b=>b.localGet(0).if().i32const(0).localSet(0).end()
            .i32const(1).drop()), 1, 'set on one way alone');
        assert.equal(dispatch(b=>b.i32const(0).localSet(0).localGet(0).if().i32const(1)
            .localSet(0).br(1).end()), 1, 'the jump inside takes 1, the one after it 0');
        // Those before the first come off the label, and are the fallback's still.
        const before = new Array(9).fill(2);
        for (const [at, found] of [[0, 0], [8, 0], [9, 1], [10, 0], [11, 0]])
        {
            assert.equal(dispatch(b=>b.i32const(at).localSet(0), before), found, `${at} of 11`);
        }
        assert.equal(dispatch(b=>b.localGet(0).localSet(0), before), 1, 'not known: any case');
    });

test('a read under a label no way to the mark has is not found: the region entered elsewhere', ()=>{
    /** Marked where the label is 0, read past a second dispatch where it is `reader`. */
    const twice = (/** @type {number[]} */ reader)=>live(b=>{
        mark(b.block().block().localGet(0).brTable([0, 1], 1).end()).end();
        read(b.block().block().localGet(0).brTable(reader, 1).end()).end();
    });
    assert.equal(twice([1, 0]), 0, 'label 1 reads, and does not pass the mark');
    assert.equal(twice([0, 1]), 1, 'label 0 reads');
});

test('a call comes back, a return and a trap do not', ()=>{
    assert.equal(live(b=>read(mark(b).localGet(0).call(0))), 1);
    assert.equal(live(b=>read(mark(b).return())), 0);
    assert.equal(live(b=>read(mark(b).unreachable())), 0);
    assert.equal(live(b=>read(mark(b).localGet(0).returnCall(0))), 0);
});
