/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Which of user32's calls are answered from words in the guest: all but one unless a run says
 * otherwise. Switched off, no word is placed or written in the guest's memory, nobody is asked to
 * tell of a change, and each call is bound as the host's alone.
 */

import '../../../../scripts/guest-code/loaded.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from '../common/guest.fixture.js';
import { TEB } from '../kernel32/teb.js';
import { createUserWords } from './user-words.js';

const NAMES = /** @type {const} */ (['GetCursorPos', 'ShowCursor', 'GetForegroundWindow',
    'GetWindowRect', 'GetClientRect', 'ClientToScreen', 'ScreenToClient', 'GetFocus',
    'GetActiveWindow', 'PeekMessage']);

/** Everything user32 tells the words, over memory of a pattern. @param {boolean | string[] | undefined} userWords */
function told(userWords){
    const bytes = new Uint8Array(0x4000).fill(0xa5);
    /** @type {string[]} */
    const asked = [];
    let free = 0x1000;
    const take = (/** @type {number} */ size)=>{
        asked.push('memory');
        free += size + 15 & -16;
        return free - (size + 15 & -16);
    };
    const words = createUserWords({ guest: guestOver(bytes), userWords, allocate: take,
        allocateCode: take, compareExchangeU32: ()=>{
            asked.push('exchange');
            return 0;
        }, whenCursorMoves: listener=>{
            asked.push('cursor');
            listener(3, 4);
        }, wordsOver: ()=>null }, ()=>asked.push('foreground'));
    const thread = { id: 0x2c, tebAddress: 0x3000 };
    const entry = { sig: 'BOOL Any(VOID)', handler: ()=>1 };
    const bound = NAMES.map(name=>/** @type {any} */ (words.inGuest(name, entry)));
    bound.forEach(one=>one.guest?.({ register: ()=>0x7000 }));
    words.queueEmpty(thread, Infinity);
    words.stirred(thread.id);
    words.queueEmpty(thread, Infinity);
    words.stirred(null);
    const counts = [words.addToShowCount(-1), words.addToShowCount(-1), words.showCount()];
    words.threadEnded(thread);
    const queue = new DataView(bytes.buffer).getUint32(0x3000 + TEB.WIN32_CLIENT_INFO, true);
    return { asked, bound, entry, counts, queue,
        written: bytes.filter(byte=>byte !== 0xa5).length };
}

test('with the words off nothing of theirs is in the guest and each call is the host\'s', ()=>{
    const { asked, bound, entry, counts, written } = told(false);
    assert.equal(written, 0, 'no byte of the guest\'s memory written');
    assert.deepEqual(asked, [], 'no room taken, nobody asked to tell of anything');
    bound.forEach((one, at)=>assert.equal(one, entry, `${NAMES[at]}: the entry as it was`));
    assert.deepEqual(counts, [-1, -2, -2], 'the count kept all the same');
});

test('with them on, or one of them, those asked for are in the guest and no other', ()=>{
    const all = told(true);
    assert.ok(all.written > 0 && all.bound.every(({ guest })=>guest !== undefined));
    const given = told(undefined);
    assert.deepEqual(given.bound.map(({ guest })=>guest !== undefined),
        NAMES.map(name=>name !== 'PeekMessage'), 'and with nothing said');
    assert.equal(given.queue, 0xa5a5a5a5, 'a queue nobody asks of in the guest is not told of');
    assert.notEqual(all.queue, given.queue);
    const one = told(['ShowCursor']);
    assert.deepEqual(one.bound.map(({ guest })=>guest !== undefined),
        NAMES.map(name=>name === 'ShowCursor'));
});
