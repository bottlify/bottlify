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
import { ROOM, walkRooms } from './ring-walk.js';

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
        const rooms = walkRooms({ memory, place: bytes=>{
            const at = next;
            next += bytes;
            return at;
        }, give: at=>void given.push(at) });
        const [one, two] = [rooms.room(ROOM.WORDS), rooms.room(ROOM.WORDS)];
        assert.equal(typeof one.next, 'function');
        one.words[ROOM.PASSED] = 5;
        two.words[ROOM.PASSED] = 2;
        two.words[ROOM.WAITING] = 3;
        const told = '7 draws passed over; made: 0 after what changes one, 0 of a kind or layout'
            + ' the processor may read, 0 over a buffer not known, 3 with bytes to send';
        assert.equal(rooms.told(), told);
        rooms.close();
        rooms.close();
        assert.deepEqual(given, [one.at * 4, two.at * 4], 'each once');
        assert.equal(rooms.told(), told);
    });
}

test('a ring in a memory of 4 GiB and more is walked, and one in another memory is not', ()=>{
    const pages = 65537n;
    const memory = new WebAssembly.Memory(/** @type {any} */ ({ initial: pages, maximum: pages,
        shared: true, address: 'i64' }));
    const rooms = walkRooms({ memory, place: ()=>PAGE, give: ()=>{} });
    const owed = createOwedStates(D3D8_COMMANDS, {}, {}, ()=>{}, [], { room: rooms.room });
    assert.notEqual(owed.walk(new Int32Array(memory.buffer, 0, 16)), null);
    assert.equal(owed.walk(new Int32Array(new SharedArrayBuffer(1 << 20))), null);
    assert.equal(owed.walk(new Int32Array(16)), null, 'shorter than where its room lies');
});
