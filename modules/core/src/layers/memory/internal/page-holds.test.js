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
