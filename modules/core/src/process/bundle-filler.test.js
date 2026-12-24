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
 * @param {{ order?: number[], here?: number[], full?: () => boolean, during?: () => void,
 *     bringMs?: number }} [how]
 */
function filling(t, count, { order, here = [], full = ()=>false, during = ()=>{},
    bringMs = 0 } = {})
{
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let now = 0;
    t.mock.method(performance, 'now', ()=>now);
    /** @type {number[][]} */
    const brought = [];
    const kept = new Set(here);
    let taken = 0;
    const filler = createFiller({ count, order, full, taken: ()=>taken, loading: ()=>1000,
        block: index=>({ offset: index * BLOCK, packed: BLOCK }),
        absent: index=>!kept.has(index),
        requestBytes: ()=>2 * BLOCK,
        async bring(blocks){
            brought.push(blocks.map(block=>block.index));
            if (bringMs > 0)
            {
                await new Promise(resolve=>setTimeout(resolve, bringMs));
            }
            blocks.forEach(block=>kept.add(block.index));
            during();
        } });
    /** Time gone by, `each` called every quarter of a second of it.
     * @param {number} ms @param {() => void} [each] */
    const pass = async(ms, each)=>{
        for (let gone = 0; gone < ms; gone += 250)
        {
            each?.();
            now += 250;
            t.mock.timers.tick(250);
            for (let k = 0; k < 20; k++)
            {
                await turn();
            }
        }
    };
    /** @param {number} index @param {number} bytes */
    const read = (index, bytes)=>{
        taken += bytes;
        filler.read(index);
    };
    return { filler, brought, kept, pass, read };
}

test('nothing is filled while the program loads or waits for a read, nor before a second is seen',
    async t=>{
        const { filler, brought, pass, read } = filling(t, 4);
        const ran = filler.run();
        await pass(4000, ()=>read(0, 300));
        assert.deepEqual(brought, [], '1200 bytes a second are a load');
        filler.readWaits();
        await pass(5000);
        assert.deepEqual(brought, [], 'nor beside a read that waits, however long');
        filler.readGoesOn();
        await pass(500);
        assert.deepEqual(brought, [[0, 1], [2, 3]]);
        await ran;
    });

test('a program that reads a little all the time has its bundle whole within the minute',
    async t=>{
        const { filler, kept, pass, read } = filling(t, 240, { bringMs: 250 });
        filler.run();
        let at = 0;
        await pass(60_000, ()=>read(at++ % 240, 160));
        assert.equal(kept.size, 240);
    });

test('the filler goes on from where the program read last, round the bundle, each block once',
    async t=>{
        /** @type {(() => void)[]} */
        const reads = [];
        const { filler, brought, pass, read } = filling(t, 10, { here: [6],
            during: ()=>reads.shift()?.() });
        reads.push(()=>read(2, 1));
        read(5, 1);
        const ran = filler.run();
        await pass(1000);
        await ran;
        assert.deepEqual(brought, [[5], [2, 3], [4], [7, 8], [9], [0, 1]],
            'one here is not asked for again');
    });

test('what the last run asked for comes first, in its order', async t=>{
    const { filler, brought, pass, read } = filling(t, 8, { order: [6, 3] });
    read(0, 1);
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
