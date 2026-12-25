/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../../../../tools/fixtures/allocation.mjs';
import { createDeviceAnswers } from './device-answers.js';
import { createOcclusionRooms } from './occlusion-rooms.js';

/** A device whose buffers map when told, and how many of them are alive. */
function rig(){
    const alive = new Set();
    /** @type {{ go: () => void, refuse: (why: Error) => void }[]} */
    const maps = [];
    let made = 0;
    /** @type {(info: { reason: string, message: string }) => void} */
    let lose = ()=>{};
    const device = {
        lost: new Promise(resolve=>{
            lose = resolve;
        }),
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
        answers: createDeviceAnswers({ device }) });
    /** What a room counted, as a promise. @param {any} room @param {number[]} [joined] */
    const read = (room, joined)=>new Promise((resolve, reject)=>rooms.read(room, joined,
        resolve, reject));
    return { rooms, read, encoder, maps, alive, lose, made: ()=>made,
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
        reads.push(r.read(room).then((/** @type {number[]} */ values)=>{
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
    const refused = r.read(r.rooms.resolve(r.encoder, 2));
    const late = r.read(r.rooms.resolve(r.encoder, 3));
    r.maps[0].refuse(new Error('lost'));
    await assert.rejects(refused, /lost/);
    r.rooms.close();
    r.maps[1].go();
    assert.equal((await late).length, 3);
    assert.equal(r.alive.size, 0);
});

test('what is owed when the device is lost is refused once, the slots joined are added, and what'
    + ' the told throws goes to the failed', async()=>{
    const r = rig();
    r.rooms.set();
    r.counts(5);
    const joined = r.read(r.rooms.resolve(r.encoder, 3), [0, 2]);
    r.maps.shift()?.go();
    assert.deepEqual(await joined, [5 + 7, 6, 7].map(count=>count * 0x40000001));
    /** @type {string[]} */
    const heard = [];
    r.rooms.read(r.rooms.resolve(r.encoder, 1), undefined, ()=>{
        throw new Error('of the told');
    }, (why, by)=>heard.push(`${by}: ${/** @type {Error} */ (why).message}`), 'one');
    r.maps.shift()?.go();
    await new Promise(done=>setImmediate(done));
    r.rooms.read(r.rooms.resolve(r.encoder, 1), undefined, ()=>assert.fail('told'),
        (why, by)=>heard.push(`${by}: ${/** @type {Error} */ (why).message}`), 'two');
    r.lose({ reason: 'unknown', message: 'a hung GPU' });
    await new Promise(done=>setImmediate(done));
    r.maps.shift()?.refuse(new Error('again'));
    await new Promise(done=>setImmediate(done));
    assert.deepEqual(heard, ['one: of the told',
        'two: the GPU was lost before an occlusion count came: a hung GPU']);
});

test('a frame\'s counts read by functions kept make what mapping a buffer does alone', async()=>{
    // The platform's own is left out: a map that is there already, one range, nothing to destroy.
    const there = { then: (/** @type {() => void} */ mapped)=>mapped() };
    const range = new ArrayBuffer(4096);
    const rooms = createOcclusionRooms({ usage: {}, most: 64, answers: createDeviceAnswers({
        device: {} }), device: { createQuerySet: ()=>({}), createBuffer: ()=>({
        mapAsync: ()=>there, getMappedRange: ()=>range, unmap(){} }) } });
    const encoder = { resolveQuerySet(){}, copyBufferToBuffer(){} };
    rooms.set();
    let told = 0;
    const tell = (/** @type {number[]} */ values)=>{
        told += values.length;
    };
    const failed = ()=>assert.fail('failed');
    const made = await bytesPerCall(()=>rooms.read(rooms.resolve(encoder, 9), undefined, tell,
        failed));
    assert.ok(told > 0);
    // The view the range is read by.
    assert.ok(made < 200, `${made} bytes a frame`);
});
