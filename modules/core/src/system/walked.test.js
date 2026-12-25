/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** A walked collection holds each once, in order, and a walk under way does not see a change. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Walked } from './walked.js';

test('each is held once, in the order added, and taken out by itself', ()=>{
    const held = new Walked();
    held.add('a');
    held.add('b');
    held.add('a');
    assert.deepEqual(held.list, ['a', 'b']);
    assert.equal(held.delete('c'), false);
    assert.equal(held.delete('a'), true);
    assert.deepEqual(held.list, ['b']);
});

test('what is taken out or added during a walk changes the next one', ()=>{
    const held = new Walked();
    held.add(1);
    held.add(2);
    const seen = [];
    for (const one of held.list)
    {
        seen.push(one);
        held.delete(2);
        held.add(3);
    }
    assert.deepEqual(seen, [1, 2]);
    assert.deepEqual(held.list, [1, 3]);
});
