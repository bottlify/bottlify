/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a map with a promise left is read as it was lent though every frame that may go to the disk
 * is there before the played side reads: what is lent is kept in the memory, nothing else, and no
 * longer than it is read.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NumberList } from '../internal/number-list.js';
import { createInPlace } from './in-place.js';
import { createLender } from './lending.js';
import { sharedGuest } from './lending.fixture.js';
import { createPromised } from './promised.js';

for (const seed of [1, 2, 3])
{
    test(`bytes mapped with a promise are read as they were lent, with every frame out that may go`
        + ` (seed ${seed})`, async()=>{
        // A read of a frame that is out is a loss, which is thrown.
        const shared = await sharedGuest({ ramBytes: 4 << 20, putOut: true,
            unread: detail=>assert.fail(detail) });
        const { ram, holds } = shared;
        const lender = createLender({ ...shared.lent, lost: detail=>assert.fail(detail) });
        const promised = createPromised({ lender, guest: shared.guest, checked: ()=>false,
            broken: detail=>assert.fail(detail) });
        const memory = createInPlace({ borrower: shared.borrower, forward: ()=>{} });
        let state = seed * 7919;
        /** @param {number} n */
        const pick = n=>{
            state = (Math.imul(state, 1103515245) + 12345) >>> 0;
            return (state >>> 8) % n;
        };
        /** The calls lent and not played: their lends, and what each storage held.
         * @type {{ lends: number[], held: [address: number, bytes: Uint8Array][] }[]} */
        const calls = [];
        const into = new NumberList();
        let most = 0;
        const play = ()=>{
            const { lends, held } = /** @type {typeof calls[number]} */ (calls.shift());
            for (let at = 0; at < lends.length; at += 3)
            {
                memory.take(lends[at + 2], lends[at], lends[at + 1]);
            }
            for (const [address, bytes] of held)
            {
                assert.deepEqual(memory.readBytes(address, bytes.length), bytes);
            }
            memory.unlend();
            lender.played();
        };
        for (let step = 0; step < 400; step++)
        {
            /** @type {[number, Uint8Array][]} */
            const held = [];
            for (let left = 1 + pick(6); left > 0; left--)
            {
                // A storage nobody else is in: one a call and a turn of its own.
                const address = 0x10000 + (step % 50) * 0x10000 + left * 0x2000 - pick(2) * 64;
                const length = 64 * (1 + pick(12));
                const bytes = Uint8Array.from({ length }, ()=>pick(256));
                ram.set(bytes, address);
                held.push([address, bytes]);
                assert.equal(promised.read(held, address, length), true);
            }
            into.clear();
            assert.ok(promised.lend(into, ()=>assert.fail('refused')) > 0);
            calls.push({ lends: into.slice(), held });
            lender.sent();
            most = Math.max(most, holds.figures().keeping);
            while (calls.length > 0 && (calls.length > 20 || pick(3) === 0))
            {
                play();
            }
        }
        while (calls.length > 0)
        {
            play();
        }
        holds.sweep();
        assert.ok(most > 1, 'several frames were kept at once');
        assert.equal(holds.figures().keeping, 0, 'and none once all was read');
        assert.equal(holds.figures().held, 0, 'no page was closed');
    });
}
