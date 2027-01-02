/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The rooms a ring's walk works in: what they tell, and that they are given back (`ring-walk.js`). */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { D3D8_COMMANDS } from '../d3d8/commands.js';
import { createOwedStates } from '../d3d8/owed-states.js';
import { commandSlot } from '../d3d9/commands.js';
import { Spans, createSpanSets } from '../../../system/byte-spans.js';
import { ROOM, ringWalks } from './ring-walk.js';

const PAGE = 65536;

for (const [wide, zero] of /** @type {const} */ ([[false, 0], [true, 0n]]))
{
    test(`what the walks came to is told after their rooms are given back, in a memory of ${
        wide ? 64 : 32} bits`, ()=>{
        const sized = (/** @type {number} */ pages)=>(wide ? BigInt(pages) : pages);
        const memory = new WebAssembly.Memory(/** @type {any} */ ({ initial: sized(4),
            maximum: sized(4), shared: true, ...wide ? { address: 'i64' } : {} }));
        /** @type {number[]} */
        const given = [];
        let next = Number(zero) + PAGE;
        const walks = ringWalks({ memory, place: bytes=>{
            const at = next;
            next += bytes;
            return at;
        }, give: at=>void given.push(at) });
        const [first, second] = [walks.root(), walks.root()];
        const [one, two] = [first.room(ROOM.WORDS), second.room(ROOM.WORDS)];
        assert.equal(typeof one.next, 'function');
        one.words[ROOM.TAKEN] = 20;
        one.words[ROOM.PASSED] = 5;
        two.words[ROOM.PASSED] = 2;
        two.words[ROOM.WAITING] = 3;
        const told = '20 records taken, 7 draws of them passed over; draws made: 0 after what'
            + ' changes one, 0 of a kind or layout'
            + ' the processor may read, 0 over a buffer not known, 3 whose indices nobody read yet';
        assert.equal(walks.told(), told, 'of every root');
        second.close();
        second.close();
        assert.deepEqual(given, [two.at * 4], 'once, and no other\'s');
        assert.equal(walks.told(), told, 'and of one that ended');
        first.close();
        assert.equal(walks.told(), told);
    });
}

test('a ring in a memory of 4 GiB and more is walked, and one in another memory is not', ()=>{
    const pages = 65537n;
    const memory = new WebAssembly.Memory(/** @type {any} */ ({ initial: pages, maximum: pages,
        shared: true, address: 'i64' }));
    const rooms = ringWalks({ memory, place: ()=>PAGE, give: ()=>{} }).root();
    const owed = createOwedStates(D3D8_COMMANDS, {}, {}, ()=>{}, [], { room: rooms.room });
    assert.notEqual(owed.walk(new Int32Array(memory.buffer, 0, 16)), null);
    assert.equal(owed.walk(new Int32Array(new SharedArrayBuffer(1 << 20))), null);
    assert.equal(owed.walk(new Int32Array(16)), null, 'shorter than where its room lies');
});

test('what the draws passed over read and was not sent is told of, each of its own storage', ()=>{
    const memory = new WebAssembly.Memory({ initial: 8, maximum: 8, shared: true });
    let free = PAGE;
    const place = (/** @type {number} */ bytes)=>(free += Math.ceil(bytes / 8) * 8)
        - Math.ceil(bytes / 8) * 8;
    const sets = createSpanSets({ memory, place });
    const [ONE, TWO, INDICES, OFFSET] = [0x10000, 0x20000, 0x30000, 0xf80];
    const stores = [ONE, TWO].map(()=>({ unsent: new Spans(sets), stale: new Spans(sets) }));
    stores[0].unsent.reset(0, 0x4000);
    stores[1].unsent.reset(0x60, 0x100);
    stores[1].stale.reset(0, 0x4000);
    /** @type {number[][]} */
    const told = [];
    const storeIn = (/** @type {number} */ number)=>({ buffer: memory.buffer, number,
        unsent: stores[number].unsent.place.at, stale: stores[number].stale.place.at,
        length: 0x4000, offset: OFFSET });
    const owed = createOwedStates({ commandSlot }, { SetStreamSource(){}, SetIndices(){},
        SetFVF(){} }, {}, ()=>{}, [], { moves: ()=>0,
        room: ringWalks({ memory, place, give: ()=>{} }).root().room,
        told: (...one)=>void told.push(one),
        known(of){
            of.afresh();
            of.reads(0);
            of.stream(0, storeIn(bound));
            of.indices(null, 2, true);
            of.named(6, 3, 10, 12, true);
            return true;
        } });
    let bound = 0;
    const ring = place(4096) / 4;
    const words = new Int32Array(memory.buffer);
    let head = ring;
    const record = (/** @type {string} */ name, /** @type {number[]} */ ...args)=>{
        words.set([commandSlot(name), 8 + args.length * 4, ...args], head);
        head += 2 + args.length;
    };
    const stream = (/** @type {number} */ pointer)=>record('SetStreamSource', 0, pointer, 0, 16);
    /** What the device has to play from `at` on: each record's place, the run ended after the last.
     * @param {number} at */
    const made = at=>{
        const walk = /** @type {any} */ (owed.walk(words));
        const run = { objects: [], next: 0 };
        const places = [];
        for (let next = walk.next(walk.at, at, head); next < head;
            next = walk.next(walk.at, next + (words[next + 1] >>> 2), head))
        {
            places.push(next);
            const draws = words[next] === commandSlot('DrawPrimitive')
                || words[next] === commandSlot('DrawIndexedPrimitive');
            owed.before(words[next], run);
            bound = words[next + 3] === -1 ? 1 : 0;
            owed.played(draws, run);
        }
        owed.endRun([]);
        return places.map(one=>words[one]);
    };
    record('SetFVF', 0x42);
    record('SetIndices', INDICES);
    stream(ONE);
    record('DrawPrimitive', 4, 0, 1);
    stream(TWO);
    // The mark of the second, for `known`.
    record('DrawPrimitive', 4, -1, 1);
    stream(ONE);
    record('DrawPrimitive', 4, 2, 1);
    record('DrawPrimitive', 4, 5, 1);
    stream(TWO);
    // From where the piece before ended, and of a page whose bytes the other side has none of.
    record('DrawPrimitive', 4, 8, 1);
    // Its indices, read before, name 10 to 12 of the vertices, of the 1000 it declares; past 20.
    record('DrawIndexedPrimitive', 4, 20, 0, 1000, 6, 1);
    // And one nobody read.
    record('DrawIndexedPrimitive', 4, 20, 0, 1000, 9, 1);
    assert.deepEqual(made(ring), ['DrawPrimitive', 'DrawPrimitive', 'DrawIndexedPrimitive']
        .map(commandSlot));
    assert.deepEqual(told, [[0, 0x20, 0x80], [1, 0x80, 0xb0], [1, 0x1e0, 0x210]]);
    // The page of what was told of is stale no more: all of it but that is unsent.
    assert.equal(stores[1].stale.find(0x80, 0x4000, true), 0x1080);
    assert.equal(stores[1].unsent.find(0x80, 0x4000, true), 0xb0);
});
