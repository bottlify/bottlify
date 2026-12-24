/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import { createFiller } from './bundle-filler.js';

const BLOCK = 100;

/**
 * A filler over `count` blocks back to back, two a request, its clock a test's.
 *
 * @param {import('node:test').TestContext} t @param {number} count
 * @param {{ order?: number[], here?: number[], full?: () => boolean, during?: () => void }} [how]
 */
function filling(t, count, { order, here = [], full = ()=>false, during = ()=>{} } = {}){
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let now = 0;
    t.mock.method(performance, 'now', ()=>now);
    /** @type {number[][]} */
    const brought = [];
    const kept = new Set(here);
    const filler = createFiller({ count, order, full, quietMs: 1000,
        block: index=>({ offset: index * BLOCK, packed: BLOCK }),
        absent: index=>!kept.has(index),
        requestBytes: ()=>2 * BLOCK,
        async bring(blocks){
            brought.push(blocks.map(block=>block.index));
            blocks.forEach(block=>kept.add(block.index));
            during();
        } });
    return { filler, brought, kept,
        /** @param {number} ms */
        async pass(ms){
            now += ms;
            t.mock.timers.tick(ms);
            for (let k = 0; k < 20; k++)
            {
                await turn();
            }
        } };
}

test('nothing is filled while the program reads, nor before it has read nothing for a second',
    async t=>{
        const { filler, brought, pass } = filling(t, 4);
        const ran = filler.run();
        await pass(999);
        assert.deepEqual(brought, []);
        filler.read(0);
        await pass(999);
        assert.deepEqual(brought, [], 'a read of what is here counts as one');
        filler.readWaits();
        await pass(5000);
        assert.deepEqual(brought, [], 'nor beside a read that waits, however long');
        filler.readGoesOn();
        await pass(999);
        assert.deepEqual(brought, []);
        await pass(1);
        assert.deepEqual(brought, [[0, 1], [2, 3]]);
        await ran;
    });

test('the filler goes on from where the program read last, round the bundle, each block once',
    async t=>{
        /** @type {(() => void)[]} */
        const reads = [];
        const { filler, brought, pass } = filling(t, 10, { here: [6],
            during: ()=>reads.shift()?.() });
        reads.push(()=>filler.read(2));
        filler.read(5);
        const ran = filler.run();
        await pass(1000);
        assert.deepEqual(brought, [[5]], 'one here is not asked for again');
        await pass(1000);
        await ran;
        assert.deepEqual(brought.slice(1), [[2, 3], [4], [7, 8], [9], [0, 1]]);
    });

test('what the last run asked for comes first, in its order', async t=>{
    const { filler, brought, pass } = filling(t, 8, { order: [6, 3] });
    filler.read(0);
    const ran = filler.run();
    await pass(1000);
    await ran;
    assert.deepEqual(brought, [[6, 7], [3, 4], [0, 1], [2], [5]]);
});

test('a filler ends where the store is full, and where it is stopped', async t=>{
    let room = 1;
    const { filler, brought, pass } = filling(t, 8, { full: ()=>room-- === 0 });
    const ran = filler.run();
    await pass(1000);
    await ran;
    assert.deepEqual(brought, [[0, 1]]);
    t.mock.reset();
    t.mock.timers.reset();
    const other = filling(t, 8);
    const stopped = other.filler.run();
    other.filler.stop();
    await stopped;
    assert.deepEqual(other.brought, []);
});
