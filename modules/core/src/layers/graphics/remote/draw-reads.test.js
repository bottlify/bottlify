/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** What the graphics thread finds of a draw's bytes where they lie, beside its copy of them. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { drawReads } from './draw-reads.js';

test('a draw\'s bytes compared where they lie: the same, others from the first to the last that is,'
    + ' and none to compare', ()=>{
    const reads = Object.create(drawReads, Object.fromEntries(['reads', 'bytes', 'others',
        'otherBytes', 'apart'].map(name=>[name, { value: 0, writable: true }])));
    reads.first = '';
    assert.equal(reads.line(), '');
    const view = new Uint8Array(64).map((_, k)=>k);
    const mine = view.slice(8);
    const lies = { view, at: 24 };
    reads.compare(lies, mine, 16, 32, 100, 400);
    assert.deepEqual([reads.reads, reads.bytes, reads.others], [1, 32, 0]);
    view[30] = view[40] = 200;
    reads.compare(lies, mine, 16, 32, 100, 400);
    assert.deepEqual([reads.others, reads.otherBytes], [1, 11]);
    assert.equal(reads.first, 'bytes 106 to 117 of 400, read from 100 to 132');
    // One beside what is read is nobody's.
    view[30] = 30;
    view[40] = 40;
    view[23] = view[56] = 200;
    reads.compare(lies, mine, 16, 32, 100, 400);
    reads.compare(null, mine, 16, 32, 100, 400);
    assert.deepEqual([reads.reads, reads.others, reads.apart], [4, 1, 1]);
});
