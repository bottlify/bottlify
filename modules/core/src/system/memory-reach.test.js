/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bufferReaching, reaches } from './memory-reach.js';
import { staleMemory } from './memory-reach.fixture.js';

test('a memory grown by another thread is reached whole: the stale buffer taken again, never'
    + ' a view cut at its old end', ()=>{
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 4, shared: true });
    const here = staleMemory(memory);
    memory.grow(2);
    assert.equal(here.buffer.byteLength, 0x10000, 'the fixture is stale until it grows');
    assert.equal(bufferReaching(here, 0x30000).byteLength, 0x30000);
    assert.equal(reaches(here, 0x30001), false);
    assert.throws(()=>bufferReaching(here, 0x30001), RangeError, 'past the memory');
});

test('a memory not shared is never grown to be asked again: its views would be detached', ()=>{
    const memory = new WebAssembly.Memory({ initial: 1 });
    const view = new Uint8Array(memory.buffer);
    assert.equal(reaches(memory, 0x10001), false);
    assert.equal(view.length, 0x10000, 'still attached');
});
