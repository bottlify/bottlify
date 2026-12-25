/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { testRun } from '../../../system/byte-run.fixture.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { guestOver } from './guest.fixture.js';
import { trackedRun } from '../../../system/byte-range.fixture.js';
import { GuestStream } from './guest-stream.js';
import { processBytes } from '../../../system/byte-range.js';
import { OwnedBytes, SharedBlock } from './owned-bytes.js';
import { liesIn } from '../../../system/buffer-now.js';

test('a stream reuses its reservation and survives a rejected append across capacities', ()=>{
    const guest = guestOver(Uint8Array.of(0, 3, 4, 5, 6));
    const file = new OwnedBytes(Uint8Array.of(1, 2), testRun);
    file.append(guest, 1, 1, 4);
    const store = file.result().buffer;
    file.append(guest, 2, 1, 4);
    assert.equal(file.result().buffer, store);
    guest.snapshot = ()=>{ throw new Error('read'); };
    assert.throws(()=>file.append(guest, 3, 2, 6, true), /read/);
    assert.deepEqual([...file.result()], [1, 2, 3, 4]);
    file.append(guestOver(Uint8Array.of(0, 5, 6)), 1, 2, 6, true);
    assert.deepEqual([...file.result()], [1, 2, 3, 4, 5, 6]);
});

test('stream growth retains only the prefix view even with a fixed backing', ()=>{
    const source = Uint8Array.of(99, 1, 2, 98);
    const file = new OwnedBytes(source.subarray(1, 3), testRun);
    const guest = guestOver(Uint8Array.of(0, 3, 4));
    file.append(guest, 1, 1, 20);
    assert.equal(file.result().length, 3);
    file.append(guest, 2, 1, 20);
    assert.deepEqual([...file.result()], [1, 2, 3, 4]);
    assert.deepEqual([...source], [99, 1, 2, 98]);
});

test('a stream stays in the run across relocation and a refused append', async()=>{
    const run = await trackedRun();
    const guest = guestOver(Uint8Array.of(0, 3, 4, 5, 6));
    const file = new OwnedBytes(Uint8Array.of(1, 2), run);
    file.append(guest, 1, 2, 4);
    assert.ok(liesIn(file.result(), run.memory));
    file.reserve(131072);
    assert.equal(run.count(), 1);
    assert.deepEqual([...file.result()], [1, 2, 3, 4]);
    const place = run.place;
    run.place = ()=>{ throw new Error('full'); };
    assert.throws(()=>file.reserve(1 << 20), /full/);
    run.place = place;
    assert.deepEqual([...file.result()], [1, 2, 3, 4]);
    file.dispose();
    file.dispose();
    run.close();
});

test('a guest stream retries the exact size after a refused doubling and trims its tail', ()=>{
    const memory = new Uint8Array(128);
    const sizes = new Map();
    const file = new GuestStream(guestOver(memory), {
        allocate(size){
            if (size > 18)
            {
                return 0;
            }
            const at = sizes.size ? 64 : 8;
            sizes.set(at, size);
            return at;
        },
        resize(at, size){
            if (size > sizes.get(at))
            {
                return false;
            }
            sizes.set(at, size);
            return true;
        },
        free: at=>sizes.delete(at),
    }, 4);
    assert.ok(file.reserve(10));
    memory.fill(77, file.start, file.start + 10);
    file.used = 10;
    assert.ok(file.reserve(14));
    file.guest.contiguous = ()=>null;
    file.guest.view = ()=>assert.fail('joined a stream');
    const fields = file.fields();
    assert.equal(fields.byteLength, 10);
    for (let at = 0; at < fields.byteLength; at++)
    {
        assert.equal(fields.getUint8(at), 77);
    }
    file.finish();
    assert.equal(sizes.get(file.base), 14);
    assert.equal(file.capacity, 10);
    file.dispose();
    assert.equal(sizes.size, 0);
});

test('shared handle blocks return once on the last release or process exit', async()=>{
    const run = await trackedRun();
    const process = processBytes(run);
    const block = new SharedBlock(process, 16);
    block.bytes.fill(7);
    const duplicate = block.retain();
    block.release();
    assert.equal(run.count(), 1);
    assert.ok(liesIn(duplicate.bytes, run.memory));
    assert.equal(duplicate.bytes[0], 7);
    duplicate.release();
    assert.equal(run.count(), 0);

    const other = new SharedBlock(process, 32);
    other.retain();
    process.scope.close();
    assert.equal(run.count(), 0);
    assert.equal(other.bytes.length, 0);
    assert.throws(()=>other.retain(), /released/);
    other.release();
    run.close();
});
