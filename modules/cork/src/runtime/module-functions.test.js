/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A region's functions read off its batch's module (`module-functions.js`): what the emitter
 * would have kept of it, to the byte, so a relink from modules makes what one from kept
 * functions made.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BATCHES, batchOf } from '../testing/image-batches.js';
import { moduleFunctions } from './module-functions.js';

/** A cache that finds nothing and notes what it is told to keep, in the order emitted. */
function noting(){
    /** @type {any[]} */
    const kept = [];
    return { kept, hits: 0, missed: 'absent', context: (/** @type {string} */ signature)=>signature,
        nameOf: (/** @type {string} */ key)=>key, take: ()=>undefined,
        withFunction: ()=>undefined,
        keep(/** @type {string} */ _key, /** @type {any} */ _shape, /** @type {any} */ one){
            // Lent by the builder until this returns.
            kept.push({ own: one.own, calls: [...one.calls],
                functions: one.functions.map((/** @type {any[]} */ [type, locals, hints, length])=>
                    [type, [...locals], [...hints], length]),
                body: Buffer.concat([one.body, one.second ?? new Uint8Array(0)]) });
        } };
}

test('a region\'s functions read off its batch\'s module are those kept as it was emitted', ()=>{
    const counts = { regions: 0, copies: 0, calls: 0, hinted: 0 };
    for (const { where, bits, name, place } of BATCHES)
    {
        const cache = noting();
        const functions = moduleFunctions(batchOf(bits, name, place, cache));
        cache.kept.forEach((one, i)=>{
            const read = functions.of(`r${i}`);
            assert.ok(read !== null, `${where}: r${i}`);
            assert.deepEqual({ ...read, body: Buffer.from(read.body) }, one, `${where}: r${i}`);
            counts.regions++;
            counts.copies += one.functions.length - 1;
            counts.calls += one.calls.length / 3;
            counts.hinted += one.functions[0][2].length > 0 ? 1 : 0;
        });
        assert.equal(functions.of(`r${cache.kept.length}`), null, `${where}: none past the last`);
    }
    console.log(counts);
    assert.ok(counts.regions > 300 && counts.copies > 20 && counts.calls > 20
        && counts.hinted > 100, JSON.stringify(counts));
});
