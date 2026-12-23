/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { grantWrites, requestWrites } from './read-back.js';
import { createSender } from './channel.js';
import { placeRings } from './ring.js';
import { createPageHolds } from '../../memory/internal/page-holds.js';
import { trackedRun } from '../../../system/byte-range.fixture.js';
import { lendingOver } from './lending.fixture.js';
import { staleMemory } from '../../../system/memory-reach.fixture.js';

const address = 2 ** 34 + 127;

function destination(){
    const memory = new SharedArrayBuffer(0x5000);
    const place = { memory, at: 0 };
    const ram = new Uint8Array(memory);
    const counts = { pins: 0, unpins: 0, bytes: 0, completed: 0 };
    const holds = createPageHolds({
        close: ()=>{
            counts.pins++;
            return true;
        },
        open: ()=>{ counts.unpins++; },
        lost: ()=>assert.fail(),
    });
    let target = 4096;
    /** @type {import('./read-back.js').OpenWrite} */
    const open = (from, length, stop)=>{
        assert.equal(from, address);
        const close = holds.write(from, length, ()=>{
            if (stop())
            {
                counts.completed++;
            }
        });
        return close && { at: target, close };
    };
    /** @param {number} size */
    const count = size=>{ counts.bytes += size; };
    return { place, open, count, holds, ram, counts, move: ()=>{ target += 4096; } };
}

test('replacing a granted page revokes the store before the old page is reused', ()=>{
    const { place, open, count, holds, ram, counts, move } = destination();
    const owner = grantWrites(place, open, count);
    let cancel = true;
    const write = requestWrites(place, (request, from, length)=>{
        owner.grant(request, from, length);
        if (cancel)
        {
            cancel = false;
            holds.writing(from, length);
            move();
        }
        return true;
    }, owner.finish);
    const bytes = Uint8Array.of(7, 9);
    assert.equal(write(address, bytes), false);
    assert.deepEqual(counts, { pins: 1, unpins: 1, bytes: 0, completed: 0 });
    assert.equal(write(address, bytes), true);
    assert.deepEqual(ram.subarray(8192, 8194), bytes);
    assert.equal(ram[4096], 0);
    owner.finish();
    assert.deepEqual(counts, { pins: 2, unpins: 2, bytes: 2, completed: 1 });
});

test('a late permission cannot approve another request and a deferred reply never waits', ()=>{
    const { place, open, count, counts } = destination();
    const owner = grantWrites(place, open, count);
    const write = requestWrites(place, (request, from, length)=>{
        if (request === 2)
        {
            owner.grant(1, from, length);
        }
        if (request === 3)
        {
            owner.grant(request, from, length);
        }
        return request !== 1;
    }, owner.finish, 0);
    const bytes = Uint8Array.of(0x56);
    assert.equal(write(address, bytes), false);
    assert.equal(write(address, bytes), false);
    assert.equal(counts.pins, 0);
    assert.equal(write(address, bytes), true);
    assert.deepEqual(counts, { pins: 1, unpins: 1, bytes: 1, completed: 1 });
});

test('a failing store and a closing worker both return permission without a second write', ()=>{
    const { place, count, counts, open, ram } = destination();
    let fail = true;
    let close = false;
    const owner = grantWrites(place, (from, length, stop)=>{
        const loan = open(from, length, stop);
        return loan && { ...loan, at: fail ? ram.length : loan.at };
    }, count);
    const write = requestWrites(place, (request, from, length)=>{
        owner.grant(request, from, length);
        if (close)
        {
            owner.finish();
        }
        return true;
    }, owner.finish);
    const bytes = Uint8Array.of(0x56);
    assert.throws(()=>write(address, bytes), RangeError);
    assert.deepEqual(counts, { pins: 1, unpins: 1, bytes: 0, completed: 0 });
    fail = false;
    close = true;
    assert.equal(write(address, bytes), false);
    assert.deepEqual(counts, { pins: 2, unpins: 2, bytes: 0, completed: 0 });
    close = false;
    assert.equal(write(address, bytes), true);
    assert.deepEqual(counts, { pins: 3, unpins: 3, bytes: 1, completed: 1 });
});

test('the run declaring a writer gone releases even a pin interrupted during the store',
    async t=>{
        const { run } = await lendingOver();
        t.after(()=>run.close());
        const peer = run.identities.join();
        const { place, open, count, counts } = destination();
        const owner = grantWrites(place, open, count, run.identity);
        const state = new Int32Array(place.memory, place.at, 1);
        Atomics.store(state, 0, 1);
        owner.grant(1, address, 12, peer.id);
        // Model termination after taking the grant and before publishing completion.
        assert.equal(Atomics.compareExchange(state, 0, -1, -2), -1);
        run.identities.gone(peer.id);
        owner.finish();
        owner.finish();
        assert.deepEqual(counts, { pins: 1, unpins: 1, bytes: 0, completed: 0 });
    });

test('the two ends send no pixel record on a grant and exactly one on refusal',
    { timeout: 5000 }, async t=>{
        const run = await trackedRun();
        const rings = placeRings(run, { calls: 4096, replies: 32768, write: true });
        const at = run.place(8192);
        const target = new Uint8Array(run.memory.buffer, at, 8192);
        let shared = 0;
        let sent = 0;
        let released = 0;
        const sender = createSender({ rings, on: {
            openWrite(from, length, stop){
                assert.equal(length, target.length);
                if (from !== address)
                {
                    return null;
                }
                return { at, close(){
                    assert.equal(stop(), true);
                    released++;
                } };
            },
            shared: bytes=>{ shared += bytes; },
            wrote(from, data){
                assert.equal(from, address + 8192);
                sent += data.length;
                assert.deepEqual([...new Set(data)], [0x22]);
            },
        } });
        const thread = new Worker(`
            const { workerData, parentPort } = require('node:worker_threads');
            Promise.all([import(workerData.ring), import(workerData.channel)])
                .then(([{ ringsAt }, { createReceiver }])=>{
                    const rings = ringsAt(workerData.memory, workerData.places);
                    const receiver = createReceiver({ rings, serve: false, played: {} });
                    const pixels = new Uint8Array(8192).fill(0x11);
                    receiver.writeBack(workerData.address, pixels);
                    parentPort.once('message', ()=>{
                        pixels.fill(0x22);
                        receiver.writeBack(workerData.address + 8192, pixels);
                        parentPort.postMessage('second');
                    });
                    parentPort.postMessage('first');
                });
        `, { eval: true, workerData: { address, places: rings.places, memory: run.memory,
            ring: new URL('./ring.js', import.meta.url).href,
            channel: new URL('./channel.js', import.meta.url).href } });
        t.after(async()=>{
            await thread.terminate();
            sender.close();
            for (const where of rings.places)
            {
                run.give(where);
            }
            run.give(at);
            run.close();
        });
        await once(thread, 'message');
        sender.take();
        assert.deepEqual([shared, released, sent], [8192, 1, 0]);
        assert.deepEqual([...new Set(target)], [0x11]);
        assert.equal(sender.received().wrote, undefined);
        thread.postMessage('again');
        await once(thread, 'message');
        sender.take();
        assert.deepEqual([shared, released, sent], [8192, 1, 8192]);
        assert.deepEqual([...new Set(target)], [0x11]);
        assert.equal(sender.received().wrote, 1);
    });

test('bytes read back land past the end the worker\'s thread saw of the memory', async()=>{
    const { run } = await lendingOver(1 << 16, -1, 0, 0, 16 << 20);
    const memory = staleMemory(run.memory);
    const at = run.place(4096);
    const target = memory.buffer.byteLength;
    run.memory.grow(1);
    const owner = grantWrites({ memory: run.memory, at }, ()=>({ at: target, close: ()=>{} }),
        ()=>{});
    const write = requestWrites({ memory, at }, (request, to, length)=>{
        owner.grant(request, to, length);
        return true;
    }, owner.finish);
    assert.equal(write(0x1000, Uint8Array.of(7, 9)), true);
    assert.deepEqual([...new Uint8Array(run.memory.buffer, target, 2)], [7, 9]);
});
