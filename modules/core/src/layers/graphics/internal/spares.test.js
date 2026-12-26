/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Spares, poisonSpares } from './spares.js';

class Thing {
    constructor(){
        this.name = 0;
    }
}

test('one let go of is the next one taken, and one is made only where none is spare', ()=>{
    let made = 0;
    const spares = new Spares(()=>{
        made++;
        return new Thing();
    });
    const [a, b] = [spares.take(), spares.take()];
    spares.letGo(a);
    assert.equal(spares.take(), a);
    assert.notEqual(spares.take(), b);
    assert.equal(made, 3);
});

test('no more are spare than was said', ()=>{
    const spares = new Spares(()=>new Thing(), 1);
    const [a, b] = [spares.take(), spares.take()];
    spares.letGo(a);
    spares.letGo(b);
    assert.equal(spares.take(), a);
    assert.notEqual(spares.take(), b);
});

test('poisoned, one let go of is given to nobody and says who reads or writes it', ()=>{
    const spares = new Spares(()=>new Thing());
    const stale = spares.take();
    poisonSpares(true);
    try
    {
        spares.letGo(stale);
        assert.notEqual(spares.take(), stale);
        assert.throws(()=>stale.name, /name of a Thing let go of was read/);
        assert.throws(()=>{
            stale.name = 1;
        }, /name of a Thing let go of was written/);
    }
    finally
    {
        poisonSpares(false);
    }
});
