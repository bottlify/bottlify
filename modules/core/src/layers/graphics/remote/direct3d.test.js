/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { playedAtOnce } from './direct3d.js';
import { sharedGuest } from './lending.fixture.js';
import { WAIT } from './wire.js';
import { liesIn } from '../../../system/buffer-now.js';

/**
 * A played side that reads each batch's first dword and gives a batch back when told:
 * what `playedAtOnce` hands it, batch by batch.
 */
const watchedPlayed = ()=>{
    /** @type {{ buffer: ArrayBufferLike, first: number }[]} */
    const read = [];
    /** @type {(() => void)[]} */
    const held = [];
    let holding = false;
    return {
        read, held,
        hold: (/** @type {boolean} */ on)=>{
            holding = on;
        },
        played: {
            /** @param {ArrayBufferLike} buffer @param {any} _each @param {number} _length @param {number} start */
            read: (buffer, _each, _length, start)=>{
                read.push({ buffer, first: new DataView(buffer).getUint32(start, true) });
                return undefined;
            },
            play: ()=>undefined,
            spent: (/** @type {ArrayBuffer} */ _buffer, /** @type {() => void} */ give)=>{
                if (holding)
                {
                    held.push(give);
                }
                else
                {
                    give();
                }
            },
        },
    };
};

test('a call played where it is made is read where it was written, in the run\'s memory', async()=>{
    const watched = watchedPlayed();
    const shared = await sharedGuest();
    const transport = playedAtOnce(/** @type {any} */ (watched.played), shared);
    for (let n = 0; n < 50; n++)
    {
        transport.writer.u32(n);
        transport.called(WAIT.NONE, 'Test');
    }
    assert.deepEqual(watched.read.map(one=>one.first), Array.from({ length: 50 }, (_, n)=>n));
    assert.ok(watched.read.every(one=>liesIn(one, shared.run.memory)),
        'every batch in the ring of calls, placed in the run\'s memory');
});

test('a batch the played side still keeps a view of is not written over: nothing after it is read'
    + ' until it is given back', async()=>{
    const watched = watchedPlayed();
    const transport = playedAtOnce(/** @type {any} */ (watched.played), await sharedGuest());
    watched.hold(true);
    transport.writer.u32(1);
    transport.called(WAIT.NONE, 'Test');
    watched.hold(false);
    for (const n of [2, 3, 4])
    {
        transport.writer.u32(n);
        transport.called(WAIT.NONE, 'Test');
    }
    assert.deepEqual(watched.read.map(one=>one.first), [1], 'the ring frees from its head');
    for (const give of watched.held.splice(0))
    {
        give();
    }
    assert.deepEqual(watched.read.map(one=>one.first), [1, 2, 3, 4],
        'given back, the batches after it are played in order');
});

test('a batch longer than a record of the ring is gathered whole in the run, and played', async()=>{
    const shared = await sharedGuest();
    /** @type {number[]} */
    const played = [];
    const transport = playedAtOnce(/** @type {any} */ ({
        /** @param {ArrayBufferLike} buffer @param {any} _each @param {number} length
         * @param {number} start */
        read: (buffer, _each, length, start)=>{
            const words = new DataView(buffer, start, length);
            for (let at = 0; at + 4 <= length; at += 4)
            {
                played.push(words.getUint32(at, true));
            }
        },
        play: ()=>undefined,
        spent: (/** @type {ArrayBuffer} */ _buffer, /** @type {() => void} */ give)=>give(),
    }), shared);
    // The fixture's ring is 256 KiB, a record of it at most half.
    const WORDS = 100_000;
    for (let n = 0; n < WORDS; n++)
    {
        transport.writer.u32(n);
    }
    transport.called(WAIT.NONE, 'Test');
    assert.equal(played.length, WORDS);
    assert.ok(played.every((word, n)=>word === n), 'every word, in order');
    transport.writer.u32(7);
    transport.called(WAIT.NONE, 'Test');
    assert.equal(played.at(-1), 7, 'and the ring goes on');
});
