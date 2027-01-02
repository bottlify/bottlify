/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createComPublisher } from '../../bridge/com-seam.js';
import { D3D7_COMMANDS } from '../d3d7/commands.js';
import { D3D8_COMMANDS } from '../d3d8/commands.js';
import { D3D9_COMMANDS } from '../d3d9/commands.js';
import { ringWalks } from '../remote/ring-walk.js';
import { random as sequence } from '../../../../../cork/src/testing/sequences.js';
import { createRingNames } from './ring-names.js';

const ID = '{00000000-0000-0000-C000-000000000001}';
const INTERFACES = [{ id: ID, methods: [] }];
const SETS = { 7: D3D7_COMMANDS, 8: D3D8_COMMANDS, 9: D3D9_COMMANDS };

/** A program's objects, published where it says, and the two ways their names are found. */
const stand = (/** @type {number} */ bits)=>{
    const sized = (/** @type {number} */ pages)=>(bits === 64 ? BigInt(pages) : pages);
    const memory = new WebAssembly.Memory(/** @type {any} */ ({ initial: sized(8),
        maximum: sized(8), shared: true, ...bits === 64 ? { address: 'i64' } : {} }));
    let end = 64;
    const run = { memory, give: ()=>{},
        place: (/** @type {number} */ bytes)=>{
            const place = end;
            end += bytes + 63 & ~63;
            return place;
        } };
    let next = 0;
    const publisher = createComPublisher({ publishInterface: ()=>next });
    const walks = ringWalks(run);
    const asked = { times: 0 };
    const watched = { ...publisher, objectAt: (/** @type {number} */ pointer)=>{
        asked.times++;
        return publisher.objectAt(pointer);
    } };
    const at = run.place(1 << 18);
    const words = new Int32Array(run.memory.buffer, at, 1 << 16);
    return { publisher, asked,
        find: createRingNames({ publisher: watched, room: walks.root().room }).of,
        publish(/** @type {number} */ pointer){
            next = pointer;
            const object = { pointer };
            publisher.publish(object, INTERFACES, ID);
            return object;
        },
        /** @param {number[]} records */
        placed(records){
            words.set(records);
            return new Uint8Array(run.memory.buffer, at, records.length * 4);
        } };
};
/** @param {number} seed */
const random = seed=>{
    const next = sequence(seed);
    return { int: (/** @type {number} */ most)=>Math.floor(next() * most),
        chance: (/** @type {number} */ part)=>next() < part };
};
/** @param {ReturnType<typeof random>} rng @param {typeof D3D9_COMMANDS} set
 * @param {number[]} pointers @param {number} count */
const runOf = (rng, set, pointers, count)=>{
    const named = set.namedArguments();
    const slots = Object.keys(set.COMMANDS).map(set.commandSlot);
    /** @type {number[]} */
    const records = [];
    for (let k = 0; k < count; k++)
    {
        const slot = slots[rng.int(slots.length)];
        const args = 32 - Math.clz32(named[slot]) + rng.int(4);
        records.push(slot, (args + 2) * 4, ...Array.from({ length: args }, (_, index)=>
            (named[slot] >>> index & 1 ? rng.chance(0.15) ? 0
                : pointers[rng.int(pointers.length)] | 0 : rng.int(1 << 30))));
    }
    return records;
};

for (const bits of [32, 64])
{
    test(`${bits} bits: a run names the objects it does looked up one by one`, ()=>{
        const rng = random(bits);
        const on = stand(bits);
        // More than the table has places for.
        const pointers = Array.from({ length: 12_000 }, (_, k)=>0x10000 + 176 * k
            + (k % 3 === 0 ? 0x80000000 : 0));
        pointers.forEach(on.publish);
        // Some name nothing.
        const all = [...pointers, 0x7000, 0x7010];
        let longest = 0;
        for (let turn = 0; turn < 600; turn++)
        {
            const set = SETS[/** @type {7 | 8 | 9} */ (7 + turn % 3)];
            // Now and then more than one pass has room for.
            const records = on.placed(runOf(rng, set, rng.chance(0.5) ? all.slice(0, 40) : all,
                turn % 20 === 0 ? 6000 : rng.int(200)));
            const expected = [...set.commandObjects(records, on.publisher.objectAt)];
            const found = on.find(set, records, []);
            assert.ok(found.length === expected.length
                && found.every((one, k)=>one === expected[k]), `turn ${turn}`);
            longest = Math.max(longest, found.length);
            // The program lets go of some, and others get their places.
            for (let k = rng.int(4); k > 0; k--)
            {
                const pointer = pointers[rng.int(40)];
                const was = on.publisher.objectAt(pointer);
                was && rng.chance(0.5) && on.publisher.unpublish(was);
                rng.chance(0.7) && on.publish(pointer);
            }
        }
        assert.ok(longest > 1023, `${longest} objects in a run, which one pass has room for`);
    });
}

test('an object known is not asked of again, published again or not', ()=>{
    const on = stand(32);
    const object = on.publish(0x5000);
    const slot = D3D9_COMMANDS.commandSlot('SetPixelShader');
    const run = ()=>on.find(D3D9_COMMANDS, on.placed([slot, 12, 0x5000]), [])[0];
    assert.equal(run(), object);
    on.publisher.publish(object, INTERFACES, ID);
    assert.equal(run(), object);
    assert.equal(on.asked.times, 1);
    on.publisher.unpublish(object);
    assert.equal(run(), null);
    const other = on.publish(0x5000);
    assert.equal(run(), other);
});

test('the longest run a ring holds is named, and nothing of it asked of again', ()=>{
    const on = stand(32);
    const objects = Array.from({ length: 2000 }, (_, k)=>on.publish(0x10000 + 176 * k));
    const slot = D3D9_COMMANDS.commandSlot('SetPixelShader');
    const count = Math.floor((128 << 10) / 12);
    const records = on.placed(Array.from({ length: count }, (_, k)=>
        [slot, 12, objects[k % objects.length].pointer]).flat());
    for (let turn = 0; turn < 3; turn++)
    {
        const found = on.find(D3D9_COMMANDS, records, []);
        assert.equal(found.length, count);
        assert.ok(found.every((one, k)=>one === objects[k % objects.length]), `turn ${turn}`);
        assert.equal(on.asked.times, objects.length, `turn ${turn}`);
    }
});

test('a run that ends in a record of no length names what came before it', ()=>{
    const on = stand(32);
    const object = on.publish(0x5000);
    const slot = D3D9_COMMANDS.commandSlot('SetPixelShader');
    const records = on.placed([slot, 12, 0x5000, slot, 0, 0x5000, slot, 12, 0x5000]);
    assert.deepEqual(on.find(D3D9_COMMANDS, records, []), [object]);
});

test('records outside the run\'s memory are looked up one by one', ()=>{
    const on = stand(32);
    const object = on.publish(0x5000);
    const records = Uint8Array.from(on.placed([D3D9_COMMANDS.commandSlot('SetPixelShader'), 12,
        0x5000]));
    assert.deepEqual(on.find(D3D9_COMMANDS, records, []), [object]);
    assert.deepEqual(on.find(D3D9_COMMANDS, records, []), [object]);
    assert.equal(on.asked.times, 2);
});
