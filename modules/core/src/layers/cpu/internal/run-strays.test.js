/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HOMES_WAIT_MS, STRAYED_MOST, STRAY_EXIT, createRunStrays } from './run-strays.js';

/**
 * A program that leaves `share` of `STRAYED_MOST` a second to the interpreter, in tenths of
 * one: when its run is left, and why.
 * @param {(ms: number) => { share: number, away: number }} at @param {number} [until]
 */
function leftAt(at, until = 30_000){
    let time = 0;
    const net = createRunStrays(()=>time, ()=>at(time).away);
    for (; time < until; time += 100)
    {
        const { share } = at(time);
        const why = share === 0 ? null : net.note(share * STRAYED_MOST / 10 - STRAY_EXIT);
        if (why !== null)
        {
            return { time, why };
        }
    }
    return null;
}

test('a run is left within a second where the memory has no home in it', ()=>{
    const left = leftAt(()=>({ share: 2, away: 0 }));
    assert.ok(left !== null && left.time < 1000, `${left?.time}`);
    assert.match(left.why, /no place in its run/);
});

test('it is kept while a frame may come home, and left once none has for seconds', ()=>{
    const left = leftAt(()=>({ share: 2, away: 328 }));
    assert.ok(left !== null && left.time >= HOMES_WAIT_MS - 200
        && left.time < HOMES_WAIT_MS + 1000, `${left?.time}`);
    assert.match(left.why, /for 5 s, with 328 of its frames/);
    assert.equal(leftAt(ms=>(ms < 4000 ? { share: 3, away: 40 } : { share: 0, away: 0 })), null);
});

test('it is kept where little is left a second, and where bursts are seconds apart', ()=>{
    assert.equal(leftAt(()=>({ share: 0.5, away: 0 })), null);
    // Half a second of each three, as a loading program's frames come home one after another.
    assert.equal(leftAt(ms=>({ share: ms % 3000 < 500 ? 4 : 0, away: 40 })), null);
});
