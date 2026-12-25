/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOcclusionRooms } from './occlusion-rooms.js';

/** A device whose buffers map when told, and how many of them are alive. */
function rig(){
    const alive = new Set();
    /** @type {{ go: () => void, refuse: (why: Error) => void }[]} */
    const maps = [];
    let made = 0;
    const device = {
        createQuerySet: ()=>{
            const set = { destroy: ()=>alive.delete(set) };
            alive.add(set);
            return set;
        },
        createBuffer: (/** @type {any} */ { size })=>{
            made++;
            const buffer = { size, bytes: new ArrayBuffer(size), mapped: false,
                mapAsync: ()=>new Promise((resolve, reject)=>maps.push({ refuse: reject, go(){
                    assert.ok(alive.has(buffer) && !buffer.mapped);
                    buffer.mapped = true;
                    resolve(undefined);
                } })),
                getMappedRange: ()=>buffer.bytes,
                unmap(){
                    buffer.mapped = false;
                },
                destroy: ()=>alive.delete(buffer) };
            alive.add(buffer);
            return buffer;
        },
    };
    let next = 1;
    const encoder = {
        resolveQuerySet(/** @type {any} */ set, /** @type {number} */ _, /** @type {number} */ count,
            /** @type {any} */ into)
        {
            assert.ok(alive.has(set) && alive.has(into) && count * 8 <= into.size);
            const words = new BigUint64Array(into.bytes);
            for (let slot = 0; slot < count; slot++)
            {
                words[slot] = BigInt(next + slot) * 0x40000001n;
            }
        },
        copyBufferToBuffer(/** @type {any} */ from, /** @type {number} */ _, /** @type {any} */ into,
            /** @type {number} */ at, /** @type {number} */ bytes)
        {
            assert.ok(alive.has(into) && !into.mapped, 'no frame writes one being read');
            new Uint8Array(into.bytes).set(new Uint8Array(from.bytes, at, bytes));
        },
    };
    const rooms = createOcclusionRooms({ device, usage: {}, most: 4096,
        answers: /** @type {any} */ ({ of: (/** @type {any} */ asked)=>asked }) });
    return { rooms, encoder, maps, alive, made: ()=>made,
        counts: (/** @type {number} */ first)=>{
            next = first;
        } };
}

test('frames count into the set and rooms they share, each reading its own, however many are'
    + ' under way and whatever each asks', async()=>{
    const r = rig();
    let state = 3;
    const below = (/** @type {number} */ n)=>{
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return Math.floor(state / 2 ** 32 * n);
    };
    /** @type {Promise<void>[]} */
    const reads = [];
    for (let frame = 0; frame < 300; frame++)
    {
        r.rooms.set();
        const count = 1 + below(frame % 50 === 0 ? 400 : 60);
        r.counts(frame + 1);
        const room = r.rooms.resolve(r.encoder, count);
        reads.push(r.rooms.read(room).then(values=>{
            assert.equal(values.length, count);
            values.forEach((value, slot)=>assert.equal(value, (frame + 1 + slot) * 0x40000001));
        }));
        while (r.maps.length > below(4))
        {
            r.maps.shift()?.go();
            await new Promise(done=>setImmediate(done));
        }
    }
    r.maps.splice(0).forEach(({ go })=>go());
    await Promise.all(reads);
    assert.ok(r.made() < 30, `${r.made()} buffers for 300 frames`);
    r.rooms.close();
    assert.equal(r.alive.size, 0);
});

test('a read a lost device refuses is refused, and what is read after the close is let'
    + ' go', async()=>{
    const r = rig();
    r.rooms.set();
    const refused = r.rooms.read(r.rooms.resolve(r.encoder, 2));
    const late = r.rooms.read(r.rooms.resolve(r.encoder, 3));
    r.maps[0].refuse(new Error('lost'));
    await assert.rejects(refused, /lost/);
    r.rooms.close();
    r.maps[1].go();
    assert.equal((await late).length, 3);
    assert.equal(r.alive.size, 0);
});
