/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { bytesPerCall } from '../../../../tools/fixtures/allocation.mjs';
import { runWords } from './placed-words.js';
import { tableViews, wholeViews } from './whole-views.js';

test('a buffer has one view of a kind, whichever was asked of last, as far as it is read',
    async()=>{
        const [a, b] = [new ArrayBuffer(10), new SharedArrayBuffer(4096)];
        const words = wholeViews(Uint32Array);
        const first = words(a);
        assert.deepEqual([first.buffer, first.byteOffset, first.length], [a, 0, 2]);
        assert.notEqual(words(b), first);
        assert.equal(words(a), first);
        assert.equal(wholeViews(Uint32Array, 16)(b).length, 16);
        const made = await bytesPerCall(()=>{
            words(a);
            words(b);
        });
        assert.ok(made < 1, `${made} bytes for two buffers by turns`);
    });

test('a view goes with its buffer: of eighty a memory grew by, those unread are let go', async()=>{
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc');
    const views = [wholeViews(Uint32Array), wholeViews(Float32Array)];
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 100, shared: true });
    /** @type {WeakRef<object>[]} */
    const seen = [];
    /** What a reader still has. @type {Uint8Array[]} */
    const read = [];
    for (let k = 0; k < 80; k++)
    {
        memory.grow(1);
        const { buffer } = memory;
        views.forEach(over=>seen.push(new WeakRef(over(buffer))));
        seen.push(new WeakRef(buffer));
        k === 40 && read.push(new Uint8Array(buffer, 0, 8));
    }
    const alive = async()=>{
        await new Promise(resolve=>setImmediate(resolve));
        gc();
        return seen.filter(one=>one.deref() !== undefined).length;
    };
    assert.ok(await alive() <= 2 * 3, 'the memory\'s own and the one read, each with two views');
    assert.equal(views[0](read[0].buffer).length, 42 * 16384);
    read.length = 0;
    assert.ok(await alive() <= 3, 'the memory\'s own');
});

const F = 65536;

test('a memory has one set of views, made again only for a place past their end', ()=>{
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 8, shared: true });
    const views = tableViews(memory);
    assert.equal(tableViews(memory), views);
    views.reach(F);
    const { doubles, signed } = views;
    doubles[8191] = 2.5;
    signed[3] = -7;
    memory.grow(2);
    views.reach(F);
    assert.equal(views.doubles, doubles, 'they reach: nothing is made');
    views.reach(3 * F);
    assert.notEqual(views.doubles, doubles);
    assert.deepEqual([views.doubles[8191], views.signed[3]], [2.5, -7], 'the same bytes');
    views.doubles[3 * 8192 - 1] = 1;
    assert.equal(new Float64Array(memory.buffer)[3 * 8192 - 1], 1);
    assert.equal(views.signed.buffer, views.doubles.buffer, 'one buffer for all of them');
    assert.equal(views.words.buffer, views.doubles.buffer);
    assert.equal(runWords({ memory })(5), views.words, 'the words of a run are these');
    assert.throws(()=>views.reach(4 * F), RangeError);
    assert.equal(views.doubles[3 * 8192 - 1], 1, 'a refusal leaves them as they were');
    const other = new WebAssembly.Memory({ initial: 1, maximum: 8, shared: true });
    assert.notEqual(tableViews(other), views);
});
