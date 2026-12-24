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
        const all = [1, 5000, 4096, 0].map(bytes=>[room.allocate(bytes), bytes]);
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
        assert.throws(()=>room.whole(()=>{
            throw new RangeError('another fault');
        }, 0), RangeError, 'no other fault is taken for it');
    });

test('a length past what a number says whole is refused before the heap is asked', ()=>{
    const room = createRoom({ allocate: bytes=>assert.fail(`asked for ${bytes}`) });
    for (const bytes of [2 ** 53, (2 ** 32 - 1) ** 2, Infinity, NaN])
    {
        assert.equal(room.whole(()=>room.allocate(bytes), 0), 0, `${bytes}`);
    }
});
