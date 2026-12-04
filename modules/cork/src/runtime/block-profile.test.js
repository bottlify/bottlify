/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formRegion } from '../region.js';
import { REACHES, reachRows, reachesOf } from './block-profile.js';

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
