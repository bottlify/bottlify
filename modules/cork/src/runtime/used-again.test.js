/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { usedAgain, watchGivenBack } from './used-again.js';

test('one given back is cleared and taken again, and no two takers have the same', ()=>{
    watchGivenBack(false);
    let made = 0;
    const pool = usedAgain(()=>({ id: ++made, names: /** @type {object | null} */ (null) }),
        one=>{
            one.names = null;
        });
    const first = pool.take(), second = pool.take();
    assert.notEqual(first, second);
    first.names = {};
    pool.give(first);
    assert.equal(first.names, null, 'names nothing while it is kept');
    assert.equal(pool.take(), first);
    assert.notEqual(pool.take(), first);
    assert.equal(made, 3);
});

test('watched, one given back throws, its field named, until it is another\'s', ()=>{
    watchGivenBack();
    const pool = usedAgain(()=>({ entry: 1, part: { at: 2 } }), one=>{
        one.entry = 0;
    }, one=>[one, one.part]);
    const first = pool.take(), { part } = first;
    pool.give(first);
    assert.throws(()=>first.entry, /'entry' of what was given back/);
    assert.throws(()=>{
        part.at = 3;
    }, /'at' of what was given back/);
    // Behind the others given back, so that what names it has the time to come to it.
    const others = Array.from({ length: 64 }, ()=>pool.take());
    assert.ok(!others.includes(first));
    others.forEach(pool.give);
    assert.equal(pool.take(), first);
    assert.deepEqual(first, { entry: 0, part: { at: 2 } });
});
