/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from '../common/guest.fixture.js';
import { createSListFunctions } from './slist.js';
import { argBytesOf } from '../../../system/signature.js';

const HEADER = 0x100;
const ITEM1 = 0x200;
const ITEM2 = 0x210;
const ITEM3 = 0x220;

function setup(){
    const bytes = new Uint8Array(0x400);
    const fns = createSListFunctions({ guest: guestOver(bytes) });
    const view = new DataView(bytes.buffer);
    /** @param {number} at */
    const u32 = at=>view.getUint32(at, true);
    const depth = ()=>fns.QueryDepthSList.handler([HEADER]);
    return { bytes, view, fns, u32, depth };
}

test('entries push and pop last in, first out, the depth counting them', ()=>{
    // kernel32's sync tests (test_slist): each push answers the entry that
    // was first before it, and a pop the entry it took.
    const { bytes, fns, u32, depth } = setup();
    bytes.fill(0xff, HEADER, HEADER + 8);
    fns.InitializeSListHead.handler([HEADER]);
    assert.equal(depth(), 0);

    assert.equal(fns.InterlockedPushEntrySList.handler([HEADER, ITEM1]), 0);
    assert.equal(fns.InterlockedPushEntrySList.handler([HEADER, ITEM2]), ITEM1);
    assert.equal(fns.InterlockedPushEntrySList.handler([HEADER, ITEM3]), ITEM2);
    assert.equal(depth(), 3);
    assert.equal(u32(HEADER), ITEM3, 'the header names the first entry');
    assert.equal(u32(ITEM3), ITEM2, 'and each entry the next');

    assert.equal(fns.InterlockedPopEntrySList.handler([HEADER]), ITEM3);
    assert.equal(depth(), 2);
    assert.equal(fns.InterlockedFlushSList.handler([HEADER]), ITEM2, 'the chain, still linked');
    assert.equal(u32(ITEM2), ITEM1);
    assert.equal(depth(), 0);
    assert.equal(fns.InterlockedPopEntrySList.handler([HEADER]), 0, 'empty');
});

test('a list pushed whole adds its count, and flushing an empty list keeps the depth', ()=>{
    const { view, u32, fns, depth } = setup();
    fns.InitializeSListHead.handler([HEADER]);
    fns.InterlockedPushEntrySList.handler([HEADER, ITEM3]);
    // The chain arrives linked by the caller: ITEM2, then ITEM1.
    view.setUint32(ITEM2, ITEM1, true);
    const pushList = fns.InterlockedPushEntrySList.natives.RtlInterlockedPushListSListEx;
    assert.equal(pushList.handler([HEADER, ITEM2, ITEM1, 42]), ITEM3);
    assert.equal(depth(), 43, 'the count as given');
    assert.equal(u32(ITEM1), ITEM3, 'the chain\'s end links to what was first');
    for (const expected of [ITEM2, ITEM1, ITEM3])
    {
        assert.equal(fns.InterlockedPopEntrySList.handler([HEADER]), expected);
    }
    assert.equal(depth(), 40);
    assert.equal(fns.InterlockedFlushSList.handler([HEADER]), 0);
    assert.equal(depth(), 40, 'an empty flush changes nothing');
    assert.deepEqual([argBytesOf(fns.InterlockedPushEntrySList), argBytesOf(pushList)], [8, 16]);
});
