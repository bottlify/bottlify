/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The storages a dynamic buffer moves between, as the core in Rust keeps them: one given back to
 * the program's heap is the buffer's no more, and the next may come at its address, of this buffer
 * or another. Seeded moves, locks, draws and storages come and gone, beside a plain map of them.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commandSlot } from '../d3d9/commands.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { createHere } from './live/twin.fixture.mjs';

const POSITION_COLOUR = 0x42;
const TRIANGLES = 4;
const DYNAMIC = 0x200;
const LENGTH = 96;
/** As many addresses as storages are ever at once and two more: each is soon another's. */
const ADDRESSES = Array.from({ length: 10 }, (_, k)=>0x10000 + k * 0x1000);

/** @param {number} seed */
const random = seed=>(/** @type {number} */ below)=>{
    seed = Math.imul(seed, 1103515245) + 12345 >>> 0;
    return (seed >>> 8) % below;
};

test('a storage given back is its buffer\'s no more, and its address another\'s', ()=>{
    for (const seed of [1, 2, 3, 4, 5, 6])
    {
        const below = random(seed);
        const gpu = createFakeDevice();
        const probe = createHere(Object.assign(gpu.device, { queue: gpu.queue }), 64, 64,
            { recordedPackets: true });
        const free = [...ADDRESSES];
        const take = ()=>free.splice(below(free.length), 1)[0];
        /** What each storage holds. @type {{ id: number, at: number[], on: number,
         *     held: Map<number, number>, drawn: number }[]} */
        const buffers = [7, 8].map(id=>{
            const base = take();
            probe.createVertexBuffer(id, LENGTH, DYNAMIC, POSITION_COLOUR, 0);
            probe.addStorage(id, base, true);
            return { id, at: [base], on: base, held: new Map(), drawn: base };
        });
        let [draws, again] = [0, 0];
        /** @type {Set<number>} */
        const gone = new Set();
        for (let step = 0; step < 600; step++)
        {
            const one = buffers[below(2)];
            const what = below(5);
            if (what === 0 && free.length > 0 && one.at.length < 8)
            {
                const address = take();
                again += gone.has(address) ? 1 : 0;
                probe.addStorage(one.id, address);
                one.at.push(address);
            }
            else if (what === 1 && one.at.length > 1)
            {
                const address = one.at[1 + below(one.at.length - 1)];
                if (address !== one.drawn)
                {
                    probe.dropStorage(one.id, address);
                    one.at.splice(one.at.indexOf(address), 1);
                    one.held.delete(address);
                    gone.add(address);
                    free.push(address);
                    assert.throws(()=>probe.lock(one.id, 0, LENGTH, 0, address));
                }
            }
            else if (what < 4)
            {
                one.on = one.at[below(one.at.length)];
                const there = probe.lock(one.id, 0, LENGTH, 0, one.on);
                const held = one.held.get(one.on);
                held === undefined || assert.ok(there.every((/** @type {number} */ byte)=>
                    byte === held), `seed ${seed}, step ${step}`);
                one.held.set(one.on, 1 + step % 250);
                there.fill(1 + step % 250);
                probe.unlock(one.id, one.on);
            }
            else
            {
                // Half of the moves are a run's own, half a call's between two.
                one.drawn = one.at[below(one.at.length)];
                const inside = below(2) === 0;
                inside || probe.renameBuffer(one.id, one.drawn);
                const calls = [...inside ? [['Buffer.Rename', 0, one.drawn]] : [],
                    ['SetFVF', POSITION_COLOUR], ['SetStreamSource', 0, Number(inside), 0, 16],
                    ['DrawPrimitive', TRIANGLES, 0, 1]];
                const words = Uint32Array.from(calls.flatMap(([name, ...args])=>
                    [commandSlot(/** @type {string} */ (name)), 8 + args.length * 4, ...args]
                        .map(Number)));
                probe.input.set(new Uint8Array(words.buffer));
                const named = inside ? [one.id, one.id] : [one.id];
                assert.equal(probe.replay(words.byteLength, named), calls.length);
                assert.equal(probe.lockedAt(one.id, 0, LENGTH, 0, 0x10),
                    probe.lockedAt(one.id, 0, LENGTH, one.drawn, 0x10), 'drawn from there');
                probe.unlock(one.id, one.drawn);
                probe.unlock(one.id, one.drawn);
                draws++;
            }
        }
        assert.ok(again > 10 && draws > 50, `${again} addresses come again, ${draws} draws`);
        assert.equal(probe.stats.draws, draws);
        buffers.forEach(one=>probe.releaseBuffer(one.id));
    }
});
