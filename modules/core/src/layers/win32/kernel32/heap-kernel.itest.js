/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The heap's Rust beside its reference (`slab-rows.js`), over everything a program can observe:
 * seeded programs of blocks taken and given back down both roads answer the same addresses and
 * leave the same bytes in the whole arena, the lock held by another thread now and then and a
 * cache the program wrote over among them; and with a second thread on the guest's side of the
 * same caches, no cell is anybody's twice by either road.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { PARTS, sourceDigest } from '../../../../scripts/build-rust-bytes.mjs';
import { CACHE, CONTROL } from './guest-heap.js';
import { SOURCE_SHA256 } from './heap-kernel.bytes.js';
import { ARENA_AT, BASE, SIZE, heapWorld } from './heap-world.fixture.js';

test('the bytes are of the source: node modules/core/scripts/build-rust-bytes.mjs', ()=>{
    assert.equal(SOURCE_SHA256, sourceDigest(PARTS.heap));
});

/** @param {number} seed */
const picker = seed=>{
    let state = seed * 7919;
    return (/** @type {number} */ n)=>{
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return Math.floor(state / 2 ** 32 * n);
    };
};
/** @typedef {ReturnType<typeof heapWorld>} World */

/**
 * One seeded program down both roads, compared at each step.
 * @param {number} seed @param {boolean} wide
 */
function program(seed, wide){
    const pick = picker(seed);
    const alignment = seed % 3 === 0 ? 16 : 8;
    const worlds = [heapWorld(false, alignment, wide), heapWorld(true, alignment, wide)];
    assert.deepEqual(worlds.map(one=>one.small.diagnostics().byKernel), [false, true]);
    /** @template T @param {(world: World) => T} ask @returns {T} */
    const both = ask=>{
        const [reference, rust] = worlds.map(ask);
        assert.deepEqual(rust, reference, `seed ${seed}`);
        return reference;
    };
    const arena = ()=>assert.ok(Buffer.from(worlds[0].memory.buffer, ARENA_AT, SIZE)
        .equals(Buffer.from(worlds[1].memory.buffer, ARENA_AT, SIZE)), `seed ${seed}: the arena`);
    const heaps = [both(one=>one.small.createHeap())];
    const { classMap } = /** @type {import('./guest-heap.js').Placement} */ (
        both(one=>one.small.placement()));
    /** @type {{ at: number, of: number }[]} */
    let live = [];
    /** @param {number} bytes @param {number} of */
    const take = (bytes, of)=>{
        const at = both(one=>one.heap.allocate(bytes, of));
        at !== 0 && live.push({ at, of });
    };
    /** @param {number} index */
    const give = index=>{
        const [{ at }] = live.splice(index, 1);
        both(one=>one.heap.free(at));
    };
    const giveAny = ()=>give(pick(live.length));
    /** The program writes over a full cache, and gives back one more, which drains it.
     * @param {number} of */
    const spoil = of=>{
        const bytes = 1 + pick(1024);
        const [cls] = both(one=>one.guest.readBytes(classMap + (bytes + 7 >>> 3), 1));
        const area = of + CONTROL.CLASSES + (cls << CONTROL.CLASS_SHIFT);
        const from = live.length;
        for (let count = 0; count < 200; count++)
        {
            take(bytes, of);
        }
        while (live.length > from + 1 && both(one=>one.guest.readU32(area)) < CACHE)
        {
            give(live.length - 1);
        }
        for (let count = 0; count < 4; count++)
        {
            const bad = [0, 1, BASE + pick(SIZE), 0xffffffff,
                both(one=>one.guest.readU32(area + CONTROL.ENTRIES))][pick(5)];
            const entry = area + CONTROL.ENTRIES + pick(64) * 8;
            both(one=>one.guest.writeU32(entry, bad));
        }
        both(one=>one.guest.writeU32(area, [CACHE, CACHE + 1, 0xffffffff][pick(3)]));
        give(live.length - 1);
        assert.equal(both(one=>one.guest.readU32(area)), CACHE - 64 + 1, 'it was drained');
        // Cells named twice may be handed out twice now, as the program asked for: none is.
        both(one=>one.guest.writeU32(area, 0));
    };
    let spoiled = 0;
    for (let turn = 0; turn < 1500; turn++)
    {
        const what = pick(100);
        const of = heaps[pick(heaps.length)];
        if (what < (turn % 500 < 320 ? 55 : 30))
        {
            take(pick([24, 24, 130, 1025, 3000][pick(5)]), of);
        }
        else if (what < 90 && live.length > 0)
        {
            giveAny();
        }
        else if (what < 93)
        {
            const bytes = 1 + pick(1024);
            const from = live.length;
            for (let count = 100 + pick(400); count > 0; count--)
            {
                take(bytes, of);
            }
            while (live.length > from)
            {
                give(live.length - 1);
            }
        }
        else if (what === 93 && heaps.length < 4)
        {
            heaps.push(both(one=>one.small.createHeap()));
        }
        else if (what === 94 && heaps.length > 1)
        {
            const [gone] = heaps.splice(pick(heaps.length), 1);
            live.filter(block=>block.of === gone).forEach(({ at })=>
                both(one=>one.heap.free(at)));
            live = live.filter(block=>block.of !== gone);
            both(one=>one.small.destroyHeap(gone));
        }
        else if (what === 95)
        {
            // Another thread has the lock, and may never give it back while this one goes on.
            both(one=>one.guest.writeU32(of + CONTROL.LOCK, 1));
            for (let i = 0; i < 20; i++)
            {
                take(pick(400), of);
                giveAny();
            }
            both(one=>one.guest.writeU32(of + CONTROL.LOCK, 0));
        }
        else if (what === 96)
        {
            spoil(of);
            spoiled++;
        }
        else if (what === 97)
        {
            both(one=>[one.heap.owned(of), one.heap.ownedBytes(of, 8)]);
        }
        turn % 100 === 0 && arena();
    }
    arena();
    assert.equal(worlds[0].rows.size, worlds[1].rows.size);
    const { refills, drains, released } = both(one=>{
        const { byKernel, ...rest } = one.small.diagnostics();
        assert.equal(typeof byKernel, 'boolean');
        return rest;
    });
    return { refills, drains, released, spoiled };
}

test('seeded programs by the Rust and by its reference: the same addresses, the same bytes', ()=>{
    const all = { refills: 0, drains: 0, released: 0, spoiled: 0 };
    for (let seed = 1; seed <= 16; seed++)
    {
        const done = program(seed, seed % 4 === 0);
        for (const key of /** @type {(keyof typeof all)[]} */ (Object.keys(all)))
        {
            all[key] += done[key];
        }
    }
    assert.ok(Object.values(all).every(count=>count > 50), JSON.stringify(all));
});

for (const kernel of [true, false])
{
    test(`two threads at one heap's caches, by the ${kernel ? 'Rust' : 'reference'}: a cell is `
        + 'one\'s', { timeout: 120000 }, async()=>{
        const { memory, small, heap } = heapWorld(kernel, 8);
        const hcb = small.createHeap();
        const placement = small.placement();
        const marks = new SharedArrayBuffer(SIZE / 8);
        const asks = new SharedArrayBuffer(16);
        const mark = new Uint8Array(marks);
        const ask = new Int32Array(asks);
        const second = new Worker(new URL('heap-second.fixture.js', import.meta.url), {
            workerData: { memory, marks, asks, hcb, placement, seed: 77, turns: 200000 } });
        const failed = new Promise((_, reject)=>second.once('error', reject));
        const pick = picker(5);
        /** @type {number[]} */
        const live = [];
        let handed = 0;
        let over = false;
        for (let turn = 0; !over; turn++)
        {
            const what = Atomics.load(ask, 0);
            if (what !== 0)
            {
                over = what === 3;
                handed++;
                ask[2] = what === 1 ? heap.allocate(ask[1], hcb)
                    : what === 2 ? Number(heap.free(ask[1])) : 0;
                Atomics.store(ask, 0, 0);
                Atomics.notify(ask, 0);
            }
            // The host's own, at the same caches meanwhile.
            for (let i = 0; i < 20; i++)
            {
                if (live.length < 40 || live.length < 400 && pick(2) === 0)
                {
                    const at = heap.allocate([16, 64, 200, 1000][pick(4)], hcb);
                    assert.equal(Atomics.exchange(mark, (at - BASE) / 8, 1), 0, 'given twice');
                    live.push(at);
                }
                else
                {
                    const [at] = live.splice(pick(live.length), 1);
                    Atomics.store(mark, (at - BASE) / 8, 0);
                    assert.equal(heap.free(at), true);
                }
            }
            // What the second thread threw is heard between turns alone.
            turn % 64 === 0 && await Promise.race([failed, new Promise(setImmediate)]);
        }
        assert.equal(ask[3], 0, 'the second thread was given none, one of another\'s, or refused');
        await second.terminate();
        const { refills, drains } = small.diagnostics();
        assert.ok(handed > 100 && refills > 20 && drains > 5,
            JSON.stringify({ handed, refills, drains }));
    });
}
