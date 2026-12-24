/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from './guest.fixture.js';
import { keepBlock, keepBytes, withGuestBlock } from './kept.js';

test('a kept block has one owner even if the guest cannot finish the transfer', ()=>{
    const guest = guestOver(new Uint8Array(64));
    const failed = new Error('transfer failed');
    const refuse = ()=>{ throw failed; };
    /** @type {number[]} */
    const returned = [];
    const heap = {
        address: 32,
        allocate(){ return this.address; },
        free(/** @type {number} */ address){ returned.push(address); },
    };
    assert.throws(()=>keepBlock({ ...guest, copy: refuse }, heap, 4, 8), failed);
    assert.throws(()=>keepBytes({ ...guest, setBytes: refuse },
        { allocate: ()=>16, release: heap.free }, Uint8Array.of(7)), failed);
    assert.deepEqual(returned, [32, 16]);
    guest.set32(4, 123);
    assert.equal(keepBlock(guest, heap, 4, 4), 32);
    assert.equal(guest.u32(32), 123);
    assert.equal(keepBytes(guest, heap, Uint8Array.of(42)), 32);
    assert.equal(guest.u8(32), 42);
    assert.deepEqual(returned, [32, 16]);
});

test('kept blocks require a way to give them back and empty ones still own a byte', ()=>{
    const guest = guestOver(new Uint8Array(64));
    assert.equal(keepBlock(guest, { allocate: ()=>assert.fail() }, 0, 0), 0);
    const heap = {
        allocate: (/** @type {number} */ bytes)=>bytes === 1 ? 32 : 0,
        free: ()=>assert.fail(),
    };
    assert.equal(keepBytes(guest, heap, new Uint8Array(0)), 32);
    assert.equal(keepBlock(guest, heap, 0, 0), 32);
    assert.equal(keepBlock(guest, heap, 64, 8), 0);
});

test('a borrowed block stays live for a thenable without finally', async()=>{
    const promise = Promise.resolve(true);
    const returned = /** @type {number[]} */ ([]);
    const held = withGuestBlock({ release: at=>returned.push(at) }, 8,
        ()=>({ then: promise.then.bind(promise) }));
    assert.deepEqual(returned, []);
    assert.equal(await held, true);
    assert.deepEqual(returned, [8]);
});

test('a borrowed block is returned once after success, a throw or a rejected call', async()=>{
    /** @type {number[]} */
    const returned = [];
    const host = { release: (/** @type {number} */ at)=>{ returned.push(at); } };
    const fault = new Error('callback failed');
    assert.equal(withGuestBlock(host, 0, ()=>1), 1);
    assert.equal(withGuestBlock(host, 8, ()=>2), 2);
    assert.throws(()=>withGuestBlock(host, 16, ()=>{ throw fault; }), fault);
    const pending = withGuestBlock(host, 24, async()=>{ throw fault; });
    assert.deepEqual(returned, [8, 16]);
    await assert.rejects(Promise.resolve(pending), fault);
    assert.equal(await withGuestBlock(host, 32, async()=>3), 3);
    assert.deepEqual(returned, [8, 16, 24, 32]);
});
