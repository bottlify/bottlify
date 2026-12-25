/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a hold makes in V8's middle compiler, where a program is for its first minutes, with
 * nothing inlined. A file of its own, as the flags are the process's.
 */

import { setFlagsFromString } from 'node:v8';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { settledBytes } from '../../graphics/opengl/allocation.fixture.js';
import { createPageHolds } from './page-holds.js';

setFlagsFromString('--no-turbofan');
setFlagsFromString('--no-maglev-inlining');

test('a hold and its opening walk the readers and make no object', async()=>{
    const HOLDS = 5000;
    let read = 0;
    let opened = 0;
    const holds = createPageHolds({ close: ()=>true, lost: assert.fail, open: ()=>{
        opened++;
    } });
    const reader = { reads: ()=>-1, kindOf: ()=>'x', claim: ()=>true, closed: ()=>false,
        readsInPlace: (/** @type {number} */ lend)=>lend >= read };
    let lend = 0;
    const made = await settledBytes(()=>{
        for (let k = 0; k < HOLDS; k++)
        {
            // A refused hold is null, and throws here.
            const hold = holds.hold(0x400000 + (k & 255) * 8192, 8192, reader);
            /** @type {{ lend: number }} */ (hold).lend = lend++;
            read = lend - 3;
        }
    }, 0) / HOLDS;
    assert.ok(opened > HOLDS / 2, `${opened} opened`);
    assert.ok(made < 8, `${made} bytes a hold`);
});

test('a hold read and opened before the next is asked for makes no object', async()=>{
    // As a program that lends one range at a time: each is the last made when it opens.
    const HOLDS = 5000;
    let read = 0;
    const holds = createPageHolds({ close: ()=>true, lost: assert.fail, open: ()=>{} });
    /** @type {import('./page-holds.js').PageReader} */
    const reader = { reads: ()=>-1, kindOf: ()=>'x', claim: ()=>true, closed: ()=>false,
        readsInPlace: lend=>lend >= read };
    let lend = 0;
    const made = await settledBytes(()=>{
        for (let k = 0; k < HOLDS; k++)
        {
            const hold = holds.hold(0x400000 + (k & 255) * 8192, 8192, reader);
            /** @type {{ lend: number }} */ (hold).lend = lend++;
            read = lend;
            reader.look?.();
        }
    }, 0) / HOLDS;
    assert.equal(holds.figures().holds, 0);
    assert.ok(made < 8, `${made} bytes a hold`);
});
