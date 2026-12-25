/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keptRooms, main } from './check-kept-rooms.mjs';

/** @param {string} body  of a function handed `hold`, `scratch`, `into` */
const lines = body=>keptRooms(`let outer;\nconst made = (hold, scratch, into)=>{\n${body}\n};`);

test('a view of a room kept in a record, an outer binding, a member or a list is found, by every'
    + ' road to it', ()=>{
    for (const body of ['const held = hold(8); return { pixels: held.bytes };',
        'const held = hold(8); const pixels = held.bytes; const shape = { pixels };',
        'outer = scratch.bytes(8);', 'into.view = hold(8).bytes.subarray(1);',
        'const held = hold(8); into.words = new Int32Array(held.bytes.buffer, 0, 2);',
        'let held; held = hold(8); into.push(held.bytes);',
        'outer ??= 1; const held = hold(8); outer = held.bytes;'])
    {
        assert.deepEqual(lines(body), [3], body);
    }
});

test('one used in the call, handed on in a call\'s own record, or whose keeper is told is'
    + ' not', ()=>{
    for (const body of ['const held = hold(8); held.bytes.fill(0); held.release();',
        'const pixels = scratch.bytes(8); into.send({ data: pixels });',
        'const held = hold(8); into.size = held.bytes.length;',
        'const held = hold(8); into.view = held.bytes; held.renewed = now=>into.again(now);',
        'const held = hold(8); into.view = held.bytes; renewsView(held, into);',
        'into.held = hold(8);', 'let view; view = scratch.bytes(8); view.fill(1);'])
    {
        assert.deepEqual(lines(body), [], body);
    }
});

test('core keeps none but those listed, and a folder with no modules is an error', ()=>{
    assert.equal(main([]), 0);
    const empty = mkdtempSync(join(tmpdir(), 'kept-rooms-'));
    try
    {
        assert.equal(main([empty]), 1);
    }
    finally
    {
        rmdirSync(empty);
    }
});
