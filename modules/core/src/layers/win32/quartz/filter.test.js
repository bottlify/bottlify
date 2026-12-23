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
