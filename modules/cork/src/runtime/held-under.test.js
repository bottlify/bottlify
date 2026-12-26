/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { moduleUnder } from '../emit/module-options.js';
import { emitBatchBy } from './emit-jobs.js';
import { HeldUnder, UNDER } from './held-under.js';
import { ownLayout } from './layout.js';

/** What a batch alone is asked with, and what no batch is (a tool's module). */
const OWN = ['progress', 'room', 'kept', 'timings', 'markBlocks'];

test('every option a module or its key is made by is one it is told apart by', ()=>{
    const read = new Set();
    const options = new Proxy({ hash: true }, { get(of, name){
        read.add(name);
        return /** @type {any} */ (of)[name];
    } });
    const layout = ownLayout({ ramSize: 1 << 20 });
    const features = { simd: true, tailCalls: true };
    moduleUnder(layout, features, {}, options);
    assert.ok(read.size > 15, `${read.size} read`);
    const module = { m: { functions: [] }, context: {}, end: ()=>new Uint8Array(0) };
    emitBatchBy(/** @type {any} */ ({ beginModule: ()=>module }), [], layout, features, options);
    assert.deepEqual([...read].filter(name=>!UNDER.includes(name) && !OWN.includes(name)), []);
});

test('what is made is held while the layout, the features and every option are the same', ()=>{
    let made = 0;
    const held = new HeldUnder(()=>({ made: ++made }));
    const layout = {}, features = {}, leaveOut = new Set();
    const of = (/** @type {any} */ options, on = layout, by = features)=>
        held.of(on, by, options).made;
    const options = { hash: true, trapPort: 7, leaveOut };
    assert.equal(of(options), 1);
    // A batch's own, and the same said by another object.
    assert.equal(of({ ...options, progress(){}, room(){}, timings: true }), 1);
    // The very object of the batch before, written over.
    options.trapPort = 8;
    assert.equal(of(options), 2);
    // One more, one less, one of another kind.
    assert.equal(of({ ...options, precise: true }), 3);
    assert.equal(of(options), 4);
    assert.equal(of({ ...options, leaveOut: new Set() }), 5);
    assert.equal(of(options, { ...layout }), 6);
    assert.equal(of(options, layout, { ...features }), 7);
});

test('one that could not be made is not held, nor what was before it', ()=>{
    let fails = false, made = 0;
    const held = new HeldUnder(()=>{
        if (fails)
        {
            throw new Error('not so');
        }
        return ++made;
    });
    const layout = {}, features = {};
    held.of(layout, features, { hash: true });
    fails = true;
    assert.throws(()=>held.of(layout, features, {}), /not so/);
    fails = false;
    assert.equal(held.of(layout, features, { hash: true }), 2);
});
