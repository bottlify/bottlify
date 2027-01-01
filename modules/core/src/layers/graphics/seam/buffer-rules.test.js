/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BufferRules, bufferRulesPlay } from './buffer-rules.js';

const BASE = 0x1100;

/** A buffer that begins within a page, in memory whose every page is always said to be written. */
const stand = ()=>{
    const rules = new BufferRules();
    const bytes = new Uint8Array(0x8000);
    const buffer = { base: BASE, length: 0x2000, usage: 0x200, lockCount: 0 };
    const guest = { foldBytes: (/** @type {number} */ at, /** @type {number} */ length,
        /** @type {Function} */ fold, /** @type {any} */ seed)=>
        fold(seed, 0, bytes.subarray(at, at + length)) };
    const watch = { take: (/** @type {number} */ at, /** @type {number} */ length)=>
        Array.from({ length: (at + length - 1 >> 12) - (at >> 12) + 1 }, (_, k)=>(at >> 12) + k) };
    bufferRulesPlay(true, rules);
    return { rules, bytes, buffer,
        draw: (/** @type {number} */ from, /** @type {number} */ to)=>
            rules.drew(buffer, from, to, guest, ()=>watch),
        times: ()=>rules.buffers[0].times };
};

test('a draw is forgotten two frames on, and one drawn again is not', ()=>{
    const { rules, bytes, draw, times } = stand();
    draw(0, 16);
    draw(0x1000, 0x1010);
    rules.presented();
    draw(0x1000, 0x1010);
    rules.presented();
    bytes[BASE]++;
    draw(0x40, 0x50);
    assert.equal(times().noLock, 0, 'drawn two frames ago');
    bytes[BASE + 0x1008]++;
    draw(0x40, 0x50);
    assert.equal(times().noLock, 1, 'drawn in the last one, on the second page');
});

test('what lies on a buffer\'s pages past its ends is not its own', ()=>{
    const { bytes, draw, times } = stand();
    draw(0, 0x2000);
    bytes[BASE - 1]++;
    bytes[BASE + 0x2000]++;
    draw(0, 0x2000);
    assert.equal(times().noLock, 0);
    bytes[BASE + 0x1fff]++;
    draw(0, 16);
    assert.equal(times().noLock, 1);
});

test('a buffer on other memory has none of its draws on it', ()=>{
    const { rules, buffer, draw, times } = stand();
    draw(0, 16);
    buffer.base += 0x2000;
    draw(0, 16);
    assert.deepEqual([times().noLock, rules.buffers.length, rules.buffers[0].draws], [0, 1, 2]);
});

test('the lines say what share of the reads is of buffers that break a rule', ()=>{
    const { rules, bytes, draw } = stand();
    assert.match(bufferRulesPlay(undefined, rules)[0], /not measured/);
    draw(0, 16);
    bytes[BASE]++;
    draw(0, 16);
    const lines = bufferRulesPlay(false, rules);
    assert.match(lines[0], /of 1 .* 1 with no lock, 0 under NOOVERWRITE.* 100\.0 % of 2 reads/);
    assert.equal(lines.length, 2);
    assert.deepEqual(bufferRulesPlay(undefined, rules), [], 'off');
});
