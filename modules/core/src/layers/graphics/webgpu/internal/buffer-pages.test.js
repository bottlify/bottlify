/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LockFlags, createCarries, createDynamicBuffer } from './buffers.js';
import { PAGE_BYTES, createBufferPages } from './buffer-pages.js';

/** @param {number} seed @returns {(below: number) => number} */
const random = seed=>below=>{
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * below);
};

/** A device whose buffers are bytes, written at once as its queue does. */
const deviceOf = ()=>{
    const alive = new Set();
    const device = { createBuffer: (/** @type {any} */ { size, label })=>{
        const buffer = { size, label, bytes: new Uint8Array(size),
            destroy: ()=>alive.delete(buffer) };
        alive.add(buffer);
        return buffer;
    }, createCommandEncoder: ()=>{
        /** @type {(() => void)[]} */
        const copies = [];
        return { copyBufferToBuffer(/** @type {any} */ from, /** @type {number} */ at,
            /** @type {any} */ into, /** @type {number} */ to, /** @type {number} */ length)
        {
            assert.notEqual(from, into, 'WebGPU copies nothing within one buffer');
            copies.push(()=>into.bytes.set(from.bytes.subarray(at, at + length), to));
        }, finish: ()=>()=>copies.forEach(copy=>copy()) };
    } };
    const queue = { writeBuffer(/** @type {any} */ buffer, /** @type {number} */ at,
        /** @type {Uint8Array} */ data, /** @type {number} */ from, /** @type {number} */ length)
    {
        assert.ok(alive.has(buffer), 'a write into what is destroyed');
        assert.ok(at % 4 === 0 && length % 4 === 0 && at + length <= buffer.size);
        buffer.bytes.set(data.subarray(from, from + length), at);
    } };
    return { device, queue, alive };
};

/** @typedef {{ gpu: any, base: number, from: number, was: Uint8Array }} Drawn */

/**
 * A program of stores written, orphaned and drawn, some let go of: what each draw read, as its
 * frame's submit has it, held to what the store held when the draw was made.
 *
 * @param {number} seed @param {boolean} paged
 */
function run(seed, paged){
    const next = random(seed);
    const { device, queue, alive } = deviceOf();
    /** The copies of the last frame recorded: before the next write, as the backend's go. */
    let copied = ()=>{};
    const settle = ()=>{
        const copy = copied;
        copied = ()=>{};
        copy();
    };
    const settled = { writeBuffer(/** @type {[any, number, any, number, number]} */ ...write){
        settle();
        queue.writeBuffer(...write);
    } };
    const pages = createBufferPages(device, 0);
    const carries = createCarries(/** @type {any} */ (device));
    const frames = { presents: 0, submits: 0, aside: 0 };
    /** @type {{ backing: any, at: number }[]} */
    let dying = [];
    const dies = (/** @type {any} */ backing)=>dying.push({ backing, at: backing.at });
    /** @type {{ store: Uint8Array, buffer: any, drawn: number }[]} */
    let kept = [];
    let roomAsked = 0;
    /** @param {any} backing */
    const gone = backing=>(backing.page ? pages.give(backing) : backing.gpu.destroy());
    const make = ()=>{
        const store = Uint8Array.from({ length: 4 + next(next(4) === 0 ? 60000 : 3000) },
            ()=>next(256));
        const buffer = createDynamicBuffer(/** @type {any} */ ({ device, queue: settled, size: store.length,
            usage: 0, label: 'one', carry: carries.add, frames, source: ()=>store,
            sourceSize: ()=>store.length, ...paged ? { pages, dropped: (/** @type {any} */ _,
                /** @type {any} */ backing)=>dies(backing), makeRoom(){
                roomAsked++;
                const old = kept.filter(one=>frames.presents - one.drawn > 12
                    && !one.buffer.placing);
                kept = kept.filter(one=>!old.includes(one));
                old.forEach(one=>one.buffer.release(gone));
                return old.length > 0;
            } } : {} }));
        buffer.unlock(buffer.lock(0, store.length, LockFlags.NOOVERWRITE));
        const one = { store, buffer, drawn: frames.presents };
        kept.push(one);
        return one;
    };
    let read = 0;
    let moved = 0;
    /** @type {{ frame: number, draws: Drawn[] }[]} */
    const recorded = [];
    /** @param {typeof recorded[number]} one */
    const submit = ({ frame, draws })=>{
        settle();
        for (const { gpu, base, from, was } of draws)
        {
            assert.ok(alive.has(gpu), 'a draw of what is destroyed');
            assert.deepEqual(gpu.bytes.subarray(base + from, base + was.length), was.subarray(from),
                `seed ${seed}, frame ${frame}`);
            read++;
        }
        frames.submits++;
        kept.forEach(({ buffer })=>buffer.endFrame());
        dying = dying.filter(({ backing, at })=>{
            if (at >= frames.submits)
            {
                return true;
            }
            gone(backing);
            return false;
        });
    };
    for (let frame = 0; frame < 60; frame++)
    {
        /** @type {Drawn[]} */
        const draws = [];
        for (let step = 0; step < 25; step++)
        {
            const act = next(10);
            const one = kept.length === 0 || act === 0 ? make() : kept[next(kept.length)];
            const { store, buffer } = one;
            if (act < 4)
            {
                const from = next(store.length);
                const to = from + 1 + next(store.length - from);
                const flags = [LockFlags.NONE, LockFlags.NOOVERWRITE, LockFlags.DISCARD][next(3)];
                const lock = buffer.lock(from, to - from, flags);
                for (let at = from; at < to; at++)
                {
                    store[at] = next(256);
                }
                buffer.unlock(lock);
            }
            else if (act === 9 && next(4) === 0)
            {
                kept = kept.filter(other=>other !== one);
                buffer.release((/** @type {any} */ backing)=>dies(backing));
            }
            else
            {
                const out = act === 8 && next(6) === 0;
                moved += Number(out);
                const gpu = out ? buffer.gpu : buffer.page;
                const { base } = buffer;
                assert.ok(!out || base === 0, 'its own is its own from the start');
                const from = next(store.length);
                buffer.markRead(from, store.length);
                one.drawn = frames.presents;
                draws.push({ gpu, base, from, was: store.slice() });
            }
        }
        copied = /** @type {any} */ (carries.finish()) ?? copied;
        frames.presents++;
        recorded.push({ frame, draws });
        // Up to three frames recorded are not on the queue yet, whose writes went ahead of them.
        while (recorded.length > next(4))
        {
            submit(/** @type {any} */ (recorded.shift()));
        }
    }
    recorded.splice(0).forEach(submit);
    const most = alive.size;
    const figures = pages.figures();
    kept.forEach(({ buffer })=>buffer.release(gone));
    dying.forEach(({ backing })=>gone(backing));
    assert.equal(pages.figures().taken, 0, 'every part given back');
    assert.equal(pages.figures().parts, 0);
    pages.close();
    assert.equal(alive.size, 0, 'nothing of the device is left');
    return { read, moved, most, roomAsked, figures };
}

test('gate: a draw reads the same bytes of a buffer in a page as of one of its own, whatever was'
    + ' written, orphaned, moved out and let go of between', ()=>{
    let moved = 0;
    let asked = 0;
    for (let seed = 1; seed <= 40; seed++)
    {
        const own = run(seed, false);
        const paged = run(seed, true);
        assert.ok(own.read > 500 && paged.read > 500);
        assert.ok(paged.most < own.most, `${paged.most} buffers for ${own.most}`);
        moved += paged.moved;
        asked += paged.roomAsked;
    }
    assert.ok(moved > 100, `${moved} moved out`);
    assert.ok(asked > 10, `${asked} times room was made`);
});

test('parts given back in any order are one free page again, and a second empty page goes', ()=>{
    const next = random(3);
    const { device, alive } = deviceOf();
    const pages = createBufferPages(device, 0);
    /** @type {any[]} */
    const parts = [];
    for (let round = 0; round < 4000; round++)
    {
        if (next(3) > 0 && round < 3000)
        {
            const part = { page: null, gpu: null, base: 0, size: 1 + next(40000) };
            pages.take(part);
            const end = part.base + part.size;
            assert.ok(part.base % 256 === 0 && end <= PAGE_BYTES);
            assert.ok(parts.every(other=>other.page !== part.page || other.base >= end
                || other.base + other.size <= part.base), 'no two share a byte');
            parts.push(part);
        }
        else if (parts.length > 0)
        {
            pages.give(parts.splice(next(parts.length), 1)[0]);
        }
    }
    assert.ok(pages.figures().pages > 3);
    parts.forEach(part=>pages.give(part));
    assert.deepEqual([pages.figures().pages, pages.figures().gaps, alive.size], [1, 1, 1]);
    pages.take({ page: null, gpu: null, base: 0, size: PAGE_BYTES });
    assert.equal(alive.size, 1, 'the whole of it');
});
