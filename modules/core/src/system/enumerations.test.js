/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEnumerations } from './enumerations.js';

const CALLBACK = 0x1000;

/** @param {(shown: number[]) => number | Promise<number>} answer */
function listing(answer){
    /** @type {number[]} */
    const given = [];
    /** @type {any[]} */
    const threads = [];
    let asked = 0;
    const enumerations = createEnumerations({
        callGuest: async(entry, args, thread)=>{
            assert.equal(entry, CALLBACK);
            threads.push(thread);
            return answer(args);
        },
        currentThread: ()=>++asked,
        allocate: bytes=>{
            given.push(bytes);
            return 0x10 * given.length;
        },
    });
    return { enumerations, given, threads };
}

const show = (/** @type {number} */ item, /** @type {number} */ at)=>[item, at];

test('an enumeration within another has a block of its own, and both are used again', async()=>{
    /** @type {number[][]} */
    const seen = [];
    const l = listing(async args=>{
        seen.push(args);
        if (args[0] === 1)
        {
            await l.enumerations.run(CALLBACK, 32, [7], show);
        }
        return 1;
    });
    await l.enumerations.run(CALLBACK, 32, [1, 2], show);
    assert.deepEqual(seen, [[1, 0x10], [7, 0x20], [2, 0x10]]);
    await l.enumerations.run(CALLBACK, 32, [1, 2], show);
    assert.deepEqual(l.given, [32, 32], 'no more room than two at once need');
    await l.enumerations.run(CALLBACK, 64, [3], show);
    assert.deepEqual(l.given, [32, 32, 64], 'a size of its own');
});

test('a callback ends it with CANCEL, or with anything but OK where that is asked', async()=>{
    for (const [answer, onlyOk, shown] of /** @type {[number, boolean, number][]} */ ([
        [0, false, 1], [2, false, 3], [2, true, 1], [1, true, 3]]))
    {
        let calls = 0;
        const l = listing(()=>{
            calls++;
            return answer;
        });
        assert.equal(await l.enumerations.run(CALLBACK, 8, [1, 2, 3], show, { onlyOk }), 0);
        assert.equal(calls, shown, `answer ${answer}, onlyOk ${onlyOk}`);
        assert.deepEqual(new Set(l.threads), new Set([1]), 'the thread that asked, for every one');
    }
});

test('without a way to call the program, or without room, nothing is named', ()=>{
    const refuse = ()=>assert.fail('nothing to show');
    assert.equal(createEnumerations({ allocate: ()=>0x10 }).run(CALLBACK, 8, [1], refuse), 0);
    assert.equal(createEnumerations({ callGuest: async()=>1, allocate: ()=>0 })
        .run(CALLBACK, 8, [1], refuse), 0);
});
