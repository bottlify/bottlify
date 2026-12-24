/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { guestOver, testAtWidths } from '../common/guest.fixture.js';
import { createFilterBase } from './filter.js';

const NEW_SEGMENT = 17;

testAtWidths('a segment is told in NewSegment\'s arguments, on either thread', async width=>{
    const guest = guestOver(new Uint8Array(0x1000), width);
    const [peer, vtable, routine] = [0x100, 0x200, 0x900];
    guest.setPtr(peer, vtable);
    guest.setPtr(vtable + NEW_SEGMENT * width, routine);
    /** @type {any[][]} */
    const calls = [];
    const base = createFilterBase(/** @type {any} */ ({
        guest,
        currentThread: ()=>null,
        callGuest: async(/** @type {number} */ entry, /** @type {any[]} */ args)=>{
            calls.push([entry, ...args]);
            return 0;
        },
        notices: {
            /**
             * @param {number} entry @param {any[]} args
             * @param {(answer: number) => void} done
             */
            deliver: (entry, args, done)=>{
                calls.push([entry, ...args]);
                done(0);
            },
        },
    }));
    const pin = /** @type {any} */ ({ peer, filter: {} });
    for (const direct of [false, true])
    {
        assert.equal(await base.deliverNewSegment(pin, 2 ** 32 + 5, -1, 1.5, direct), 0);
    }
    // Two REFERENCE_TIMEs and a double: two words each on an i386 stack.
    const told = width === 8
        ? [routine, peer, 0x1_0000_0005n, 0xffff_ffff_ffff_ffffn, 0x3ff8_0000_0000_0000n]
        : [routine, peer, 5, 1, 0xffffffff, 0xffffffff, 0, 0x3ff80000];
    assert.deepEqual(calls, [told, told]);
});

testAtWidths('a sample whose SetActualDataLength fails is delivered all the same', async width=>{
    // Wine's quartz avidec.c (sample_SetActualDataLength): the sink's own sample answers
    // E_FAIL there, and its Receive is called with the frame in it.
    const guest = guestOver(new Uint8Array(0x4000), width);
    const [peer, allocator, media] = [0x100, 0x200, 0x300];
    for (const object of [peer, allocator, media])
    {
        guest.setPtr(object, object + 0x10);
        for (let slot = 0; slot < 19; slot++)
        {
            guest.setPtr(object + 0x10 + slot * width, 0x10000 + object * 0x100 + slot);
        }
    }
    /** @type {string[]} */
    const calls = [];
    const base = createFilterBase(/** @type {any} */ ({ guest, currentThread: ()=>null,
        allocate: ()=>0x3000, free: ()=>{},
        callGuest: async(/** @type {number} */ entry, /** @type {any[]} */ args)=>{
            const name = `${((entry - 0x10000) >> 8).toString(16)}.${entry & 0xff}`;
            calls.push(name);
            if (name === '200.7')
            {
                guest.setPtr(args[1], media);
            }
            if (name === '300.3')
            {
                guest.setPtr(args[1], 0x2000);
            }
            return name === '300.4' ? 8 : name === '300.12' ? 0x80004005 : 0;
        } }));
    const pin = /** @type {any} */ ({ peer, memInput: peer, allocator, filter: {} });
    assert.equal(await base.deliver(pin, { data: Uint8Array.of(1, 2, 3, 4) }, true), 0);
    assert.equal(calls.filter(name=>name === '100.6').length, 1, 'Receive');
    assert.equal(guest.u32(0x2000), 0x04030201);
});

testAtWidths('a failed allocator commit rolls back the outputs before the filter starts',
    async width=>{
        const guest = guestOver(new Uint8Array(0x1000), width);
        const first = 0x100;
        const second = 0x200;
        for (const self of [first, second])
        {
            guest.setPtr(self, self + 16);
            guest.setPtr(self + 16 + width * 5, 5);
            guest.setPtr(self + 16 + width * 6, 6);
        }
        let refuse = true;
        /** @type {number[][]} */
        const calls = [];
        const base = createFilterBase(/** @type {any} */ ({ guest, currentThread: ()=>null,
            callGuest: async(/** @type {number} */ slot, /** @type {number[]} */ [self])=>{
                calls.push([self, slot]);
                return refuse && self === second && slot === 5 ? 0x80040212 : 0;
            } }));
        const filter = /** @type {any} */ ({
            state: base.STATE_STOPPED,
            pins: [first, second].map(allocator=>({ allocator, spec: { direction: 'output' } })),
        });
        assert.equal(await base.changeState(filter, base.STATE_PAUSED) >>> 0, 0x80040212);
        assert.equal(filter.state, base.STATE_STOPPED);
        assert.deepEqual(calls, [[first, 5], [second, 5], [first, 6]]);
        refuse = false;
        calls.length = 0;
        assert.equal(await base.changeState(filter, base.STATE_RUNNING), 0);
        assert.equal(await base.changeState(filter, base.STATE_PAUSED), 0);
        assert.equal(await base.changeState(filter, base.STATE_STOPPED), 0);
        assert.deepEqual(calls, [[first, 5], [second, 5], [first, 6], [second, 6]]);
    });
