/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRoom } from './room.js';

test('with no heap at all every allocation has an address of its own, and none is given back',
    ()=>{
        const room = createRoom({ free: ()=>assert.fail('nothing of a heap to give back') });
        // Past 2 GiB and 4 GiB too, which are no numbers of 32 bits.
        const all = [1, 5000, 2 ** 31, 2 ** 33 + 1, 4096, 0].map(bytes=>
            [room.allocate(bytes), bytes]);
        all.forEach(([at, bytes], index)=>{
            assert.ok(at > 0 && (index === 0 || at >= all[index - 1][0] + all[index - 1][1]));
            room.free(at);
            void bytes;
        });
    });

test('a heap that refuses is never made up for: the call is refused, and gives back what it took',
    ()=>{
        /** @type {number[]} */
        const given = [];
        let left = 2;
        const room = createRoom({ allocate: ()=>(left-- > 0 ? 0x1000 * (left + 1) : 0),
            free: address=>given.push(address) });
        assert.throws(()=>{
            left = 0;
            room.allocate(16);
        }, /no room for 16 bytes/, 'outside a call nobody answers for it');
        left = 2;
        assert.equal(room.whole(()=>[1, 2, 3].map(()=>room.allocate(16)), 'refused'), 'refused');
        assert.deepEqual(given, [0x1000, 0x2000], 'the last first');
        // One call in another: what the inner took is the outer's to give back.
        given.length = 0;
        left = 2;
        assert.equal(room.whole(()=>{
            assert.equal(room.whole(()=>room.allocate(16), 0), 0x2000);
            room.allocate(16);
            return room.allocate(16);
        }, 0), 0);
        assert.deepEqual(given, [0x1000, 0x2000]);
        // What the call gave back itself is not given back again; what is no address is let go.
        given.length = 0;
        left = 2;
        /** @type {string[]} */
        const order = [];
        assert.equal(room.whole(()=>{
            const first = room.allocate(16);
            room.ifRefused(()=>order.push(`beside ${given.length}`));
            room.free(first);
            room.allocate(16);
            return room.allocate(16);
        }, 0), 0);
        assert.deepEqual([given, order], [[0x2000, 0x1000], ['beside 2']]);
        assert.throws(()=>room.whole(()=>{
            throw new RangeError('another fault');
        }, 0), RangeError, 'no other fault is taken for it');
    });

test('a refusal is told once of a kind, with the bytes there was no room for', ()=>{
    /** @type {string[]} */
    const lost = [];
    const room = createRoom({ allocate: ()=>0, lost: detail=>lost.push(detail) });
    for (const what of ['CreateTexture', 'CreateTexture', 'Reset', undefined])
    {
        assert.equal(room.whole(()=>room.allocate(4096), 0, what), 0);
    }
    assert.equal(lost.length, 2);
    assert.match(lost[0], /^CreateTexture refused: .* no room for 4096 bytes/);
    assert.match(lost[1], /^Reset refused/);
});

test('a length past what a number says whole is refused before the heap is asked', ()=>{
    const room = createRoom({ allocate: bytes=>assert.fail(`asked for ${bytes}`) });
    for (const bytes of [2 ** 53, (2 ** 32 - 1) ** 2, Infinity, NaN])
    {
        assert.equal(room.whole(()=>room.allocate(bytes), 0), 0, `${bytes}`);
    }
});

test('what is given out is counted by what it is for, and a refused call\'s leaves the count', ()=>{
    let next = 0;
    let left = 4;
    const room = createRoom({ allocate: ()=>(left-- > 0 ? next += 0x1000 : 0), free: ()=>{} });
    const MIB = 1 << 20;
    const managed = room.allocate(2 * MIB, true, 'texture-managed');
    room.allocate(MIB, false, 'target');
    assert.equal(room.whole(()=>[room.allocate(MIB, true, 'texture-default'),
        room.allocate(MIB, true, 'texture-default'), room.allocate(MIB, true, 'texture-default')],
    null), null);
    const said = room.held().split('; ');
    assert.deepEqual(said.sort(), ['target 1: 1.00 MiB (most 1.00)',
        'texture-default 0: 0.00 MiB (most 2.00)', 'texture-managed 1: 2.00 MiB (most 2.00)']);
    room.free(managed);
    room.free(managed);
    assert.match(room.held(), /texture-managed 0: 0\.00 MiB/);
});
