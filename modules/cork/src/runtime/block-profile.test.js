/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formRegion } from '../region.js';
import { REACHES, reachRows, reachesOf, stopKinds, stopRows } from './block-profile.js';

test('reachesOf names how forming reached each block', ()=>{
    const code = [
        0x85, 0xc0, // 1000 test eax, eax
        0x74, 0x06, // 1002 jz 100a
        0xe8, 0x03, 0x00, 0x00, 0x00, // 1004 call 100c
        0xc3, // 1009 ret
        0xc3, // 100a ret
        0x90, // 100b
        0x40, // 100c inc eax
        0xc3, // 100d ret
    ];
    const read = (/** @type {number} */ at)=>code[at - 0x1000] ?? 0;
    const region = formRegion(read, 0x1000);
    const names = new Map([...reachesOf(region)].map(([at, kind])=>[at, REACHES[kind]]));
    assert.deepEqual(Object.fromEntries(names), { 4096: 'entry', 4100: 'notTaken',
        4105: 'return', 4106: 'taken', 4108: 'callee' });
    const formed = new Map([...reachesOf(region)].map(([at, kind])=>
        [at, /** @type {[number, boolean, number, boolean]} */ ([kind, at === 0x1000, 1, false])]));
    const rows = reachRows(formed, new Map([[0x100a, 3]]), at=>at === 0x1000);
    assert.deepEqual(rows['hot taken'], { blocks: 1, bytes: 1, unseen: 1, unseenBytes: 1,
        unseenRan: 1, ran: 1 });
    assert.deepEqual(rows['hot callee'], { blocks: 1, bytes: 1, unseen: 1, unseenBytes: 1,
        unseenRan: 0, ran: 0 });
});

test('stopKinds tells a stop on a loop from one that rejoins and one that ends', ()=>{
    const code = [
        0x85, 0xc0, // 1000 test eax, eax
        0x74, 0x09, // 1002 jz 100d
        0x78, 0x0a, // 1004 js 1010
        0x7a, 0x0a, // 1006 jp 1012
        0x40, // 1008 inc eax
        0xc3, // 1009 ret
        0x90, 0x90, 0x90,
        0x40, // 100d inc eax
        0xeb, 0xf0, // 100e jmp 1000
        0xeb, 0xf6, // 1010 jmp 1008
        0x41, // 1012 inc ecx
        0xc3, // 1013 ret
    ];
    const read = (/** @type {number} */ at)=>code[at - 0x1000] ?? 0;
    const kinds = stopKinds(formRegion(read, 0x1000), [0x100d, 0x1010, 0x1012]);
    assert.deepEqual([...kinds], [[0x100d, 'loop'], [0x1010, 'rejoins'], [0x1012, 'ends']]);
    const one = { stops: kinds, own: new Set([0x100d]) };
    const two = { stops: new Map([[0x100d, 'loop']]), own: new Set() };
    assert.deepEqual(stopRows([two, one], new Map([[0x1010, 5], [0x1000, 9]])), [
        [0x1010, 5, 1, false, 'rejoins'], [0x100d, 0, 2, true, 'loop'],
        [0x1012, 0, 1, false, 'ends']]);
});
