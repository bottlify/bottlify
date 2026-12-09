/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPageHolds } from './page-holds.js';

test('a store that waits on a held page is counted with how long it waited, and a hold that'
    + ' cannot close its pages is counted refused', ()=>{
    let closable = true;
    /** @type {string[]} */
    const lost = [];
    const holds = createPageHolds({ close: ()=>closable, open: ()=>{},
        lost: detail=>void lost.push(detail) });
    assert.deepEqual(holds.figures(), { held: 0, waited: 0, waitedMs: 0, maxWaitMs: 0,
        timedOut: 0, refused: 0, holding: 0 });
    let read = false;
    assert.equal(holds.hold(0x1000, 0x2000, { settled: ()=>read, wait: ()=>{
        // The reader takes a while, then is done.
        const until = performance.now() + 5;
        while (performance.now() < until)
        {
            // waiting
        }
        read = true;
        return true;
    } }), true);
    assert.equal(holds.figures().holding, 0x2000);
    holds.writing(0x1800, 4);
    const after = holds.figures();
    assert.equal(after.waited, 1, 'the store waited once');
    assert.ok(after.waitedMs >= 4 && after.maxWaitMs >= 4, JSON.stringify(after));
    assert.equal(after.holding, 0, 'and the pages were let go');
    // A read already done costs a store nothing.
    read = true;
    assert.equal(holds.hold(0x3000, 0x1000, { settled: ()=>read, wait: ()=>true }), true);
    holds.writing(0x3000, 4);
    assert.equal(holds.figures().waited, 1);
    closable = false;
    assert.equal(holds.hold(0x5000, 0x1000, { settled: ()=>false, wait: ()=>true }), false);
    assert.equal(holds.figures().refused, 1, 'a page that could not be closed');
    assert.deepEqual(lost, []);
});

test('a hold costs the same however many holds are outstanding: those done are let go from'
    + ' the oldest, and the look stops at the first not done', ()=>{
    /** @type {Set<number>} */
    const open = new Set();
    const holds = createPageHolds({ close: ()=>true, open: address=>void open.add(address),
        lost: ()=>{} });
    let looks = 0;
    let readUpTo = -1;
    /** @param {number} index */
    const until = index=>({ settled: ()=>{
        looks++;
        return index <= readUpTo;
    }, wait: ()=>true });
    /** The looks at readers the next `count` holds make, the last one's pages its own. @param {number} from @param {number} count */
    const looksOver = (from, count)=>{
        looks = 0;
        for (let index = from; index < from + count; index++)
        {
            holds.hold(index * 0x1000, 0x1000, until(index));
        }
        return looks;
    };
    const few = looksOver(0, 64);
    const many = looksOver(64, 4096);
    assert.ok(many <= 4096 * (few / 64 + 1), `${many} looks for 4096 holds, ${few} for 64`);
    // The reader done with the first 100: the next hold lets them go, oldest first.
    readUpTo = 99;
    looksOver(5000, 1);
    assert.equal(open.size, 100);
    assert.ok(open.has(0) && open.has(99 * 0x1000) && !open.has(100 * 0x1000));
});
