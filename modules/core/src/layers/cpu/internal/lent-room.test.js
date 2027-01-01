/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { createLentRoom, lentRoomBytes } from './lent-room.js';

const MIB = 2 ** 20, PAGE = 0x10000, LENGTH = 8;

/** A run of 64 MiB with homes, and the lent room of two executors.
 * @param {import('node:test').TestContext} t */
async function opened(t){
    const run = await createMemory({ memory: { hot: 64 * MIB, window: 2 ** 31 }, threads: 4 });
    t.after(()=>run.close());
    const own = /** @type {import('./lent-room.js').HomePages} */ (run.pages);
    let edge = own.homesEnd();
    assert.ok(edge > 0, 'Cellar tells it');
    const short = { demand: 0, spare: 0 };
    const pages = { ...run.pages, homesEnd: ()=>edge, demand: ()=>short.demand,
        spare: ()=>short.spare };
    const words = new Int32Array(new SharedArrayBuffer(lentRoomBytes(2)));
    const held = [0, 0];
    const rooms = held.map((_, index)=>createLentRoom({ words, index, pages, length: LENGTH,
        budget: { take: bytes=>{
            held[index] += bytes;
            return true;
        }, give: bytes=>{
            held[index] -= bytes;
        } },
        clear: (page, count)=>void new Uint8Array(run.memory.buffer, page * PAGE, count * PAGE)
            .fill(0) }));
    return { run, rooms, held, words, short,
        /** The program's part ends at a share of the run's pages. @param {number} share */
        programTo: (/** @type {number} */ share)=>{
            edge = Math.floor(run.pages.count * share);
        } };
}

test('pages are lent at the far end, zeros, and go back before the program is there', async t=>{
    const { run, rooms: [one], held, programTo } = await opened(t);
    const free = run.pages.free();
    programTo(0.5);
    assert.equal(one.begin(), false);
    const at = one.take();
    assert.ok(at / PAGE >= run.pages.count * 7 / 8, `${at / PAGE} of ${run.pages.count}`);
    assert.equal(one.take(), at, 'asked again: the same');
    assert.deepEqual([run.pages.free(), held[0]], [free - LENGTH, LENGTH * PAGE]);
    const bytes = new Uint8Array(run.memory.buffer, at, LENGTH * PAGE);
    assert.ok(bytes.every(byte=>byte === 0));
    bytes.fill(7);
    one.end();
    programTo(0.8);
    assert.equal(one.begin(), false, 'near, and not yet too near');
    one.end();
    programTo(0.9);
    assert.equal(one.begin(), true);
    assert.deepEqual([run.pages.free(), held[0]], [free, 0]);
    // Nor are they lent again: a program's part of the homes only grows.
    assert.equal(one.take(), 0);
    programTo(0.5);
    const anew = one.take();
    assert.ok(new Uint8Array(run.memory.buffer, anew, LENGTH * PAGE).every(byte=>byte === 0),
        'zeros again, though written before');
});

test('what an executor has between its slices goes back as another\'s program grows, and never'
    + ' what it has in one', async t=>{
    const { run, rooms: [grower, other], held, programTo } = await opened(t);
    const free = run.pages.free();
    programTo(0.5);
    other.begin();
    assert.ok(other.take() > 0);
    programTo(0.9);
    grower.grows();
    assert.equal(run.pages.free(), free - LENGTH, 'it is at them');
    other.end();
    grower.grows();
    assert.equal(run.pages.free(), free);
    assert.equal(other.begin(), true, 'it finds them gone');
    assert.equal(held[1], 0);
    other.end();
    assert.equal(other.begin(), false);
});

test('pages wanted that the cache has none to give for send them back, and each time they are'
    + ' asked for longer before they are lent again', async t=>{
    const { rooms: [one], short, programTo } = await opened(t);
    programTo(0.5);
    const asked = [];
    for (let time = 0; time < 5; time++)
    {
        let asks = 1;
        for (; one.take() === 0; asks++);
        asked.push(asks);
        Object.assign(short, { demand: 3, spare: 5 });
        assert.equal(one.begin(), false, 'the cache gives for them');
        short.spare = 2;
        assert.equal(one.begin(), true);
        short.demand = 0;
    }
    assert.deepEqual(asked, [1, 2, 3, 5, 9]);
});

test('a worker gone in a slice leaves nothing lent', async t=>{
    const { run, rooms: [owner, other], words, programTo } = await opened(t);
    const free = run.pages.free();
    programTo(0.5);
    other.begin();
    other.take();
    owner.ended(1);
    assert.deepEqual([run.pages.free(), [...words]], [free, [0, 0]]);
    owner.ended();
    assert.equal(run.pages.free(), free);
});

test('none are lent where the program is near, or none so many lie together', async t=>{
    const { run, rooms: [one], held, programTo } = await opened(t);
    programTo(0.76);
    assert.equal(one.take(), 0);
    programTo(0.5);
    while (run.pages.takeRun(LENGTH) !== null)
    {
        // Each run there is.
    }
    assert.equal(one.take(), 0);
    assert.deepEqual([held[0], one.counts.refused, one.counts.lent], [0, 2, 0]);
});
