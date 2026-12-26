/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { MOST, spanRooms } from './span-rooms.js';

const MIB = 1 << 20;
/** A run's memory of its own, and the rooms asked of the cache beside it. */
async function rig(hot = 32 * MIB){
    const run = await createMemory({ memory: { hot, limit: hot, reserve: 0 }, threads: 2 });
    /** @type {number[]} */
    const asked = [];
    const rooms = spanRooms(run, 'test');
    return { run, asked, rooms, hold: (/** @type {number} */ length, whole = false)=>
        rooms.hold(length, whole, size=>{
            asked.push(size);
            return /** @type {any} */ ({ bytes: new Uint8Array(size), release: ()=>{},
                until: ()=>{} });
        }) };
}

test('a level\'s thousands of small stores ask the cache for nothing, each zeros of its own',
    async()=>{
        const { rooms, hold, asked } = await rig();
        const sizes = Array.from({ length: 5000 }, (_, k)=>64 + k * 37 % 4000);
        const held = sizes.map(size=>hold(size));
        assert.deepEqual(asked, []);
        held.forEach((one, k)=>{
            assert.equal(one.bytes.length, sizes[k]);
            assert.ok(one.bytes.buffer instanceof SharedArrayBuffer);
            one.bytes.fill(k & 0xff);
        });
        assert.ok(held.every(({ bytes }, k)=>bytes.every(byte=>byte === (k & 0xff))),
            'none lies over another');
        const { steps, bytes, usedBytes } = rooms.figures();
        const total = sizes.reduce((sum, size)=>sum + size, 0);
        assert.ok(bytes < 1.5 * total, `${bytes} bytes in ${steps} steps for ${total}`);
        assert.ok(usedBytes >= total);
        held.forEach(one=>one.release());
        held.forEach(one=>one.release());
        assert.equal(rooms.figures().held, 0, 'let go of twice is let go of once');
        assert.ok(hold(3000).bytes.every(byte=>byte === 0), 'and what is placed there is zeros');
    });

test('a long store, and one there is no span for, has a room of the cache', async()=>{
    const { hold, asked, rooms } = await rig(4 * MIB);
    hold(MOST);
    assert.deepEqual(asked, []);
    hold(MOST + 1);
    assert.deepEqual(asked, [MOST + 1]);
    while (asked.length < 2)
    {
        hold(MOST);
    }
    assert.equal(asked[1], MOST);
    assert.equal(rooms.figures().elsewhere, 2);
});

test('a store defined again is the same memory while it is of a size with it', async()=>{
    const { hold } = await rig();
    const one = hold(4000);
    one.bytes.fill(7);
    const again = /** @type {any} */ (one).again;
    assert.equal(again.call(one, 4097, 4000), null, 'too long');
    assert.equal(again.call(one, 1000, 1500), null, 'over twice what it needs');
    const same = again.call(one, 3000, 4000);
    assert.equal(same.byteOffset, one.bytes.byteOffset);
    assert.ok(same.subarray(0, 3000).every((/** @type {number} */ byte)=>byte === 0), 'zeros');
    same.fill(9);
    assert.ok(again.call(one, 4000, 4000, true)[0] === 9, 'as it was, for one written whole');
    one.release();
    assert.equal(again.call(one, 4000, 4000), null, 'let go of');
});

test('empty steps are let go of between turns, and all of it with the last store', async t=>{
    const { run, rooms, hold } = await rig();
    const before = run.figures().pages.free;
    const held = Array.from({ length: 64 }, ()=>hold(100_000));
    const [kept] = held;
    const full = rooms.figures().steps;
    assert.ok(full > 20, `${full} steps`);
    held.slice(1).forEach(one=>one.release());
    const real = Date.now;
    let later = 0;
    t.after(()=>{
        Date.now = real;
    });
    Date.now = ()=>real() + later;
    // Cellar lets a step go some seconds after it was found empty.
    for (let look = 0; look < 6; look++)
    {
        later += 1500;
        rooms.look();
    }
    assert.ok(rooms.figures().steps <= 2, `${rooms.figures().steps} steps for one store`);
    kept.release();
    rooms.look();
    assert.equal(rooms.figures().steps, 0);
    assert.equal(run.figures().pages.free, before);
});

test('a holder that ends gives all of it back, whatever is held, and once', async()=>{
    const { run, rooms, hold } = await rig();
    const before = run.figures().pages.free;
    const held = Array.from({ length: 40 }, ()=>hold(50_000));
    rooms.close();
    rooms.close();
    assert.equal(run.figures().pages.free, before);
    held.forEach(one=>one.release());
    assert.equal(rooms.figures().held, 0);
    assert.equal(run.figures().pages.free, before);
});

test('a store whose owner is collected gives its span back', async()=>{
    const { rooms, hold } = await rig();
    (()=>{
        hold(5000).until({});
    })();
    setFlagsFromString('--expose-gc');
    const collect = runInNewContext('gc');
    for (let turn = 0; turn < 20 && rooms.figures().held > 0; turn++)
    {
        collect();
        await new Promise(resolve=>setTimeout(resolve));
    }
    assert.equal(rooms.figures().held, 0);
});
