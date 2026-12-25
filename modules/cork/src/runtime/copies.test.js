/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formRegion } from '../region.js';
import { copiesOf } from './copies.js';

const BASE = 0x1000;
/** A `rel32` from the end of a jump or a call to an address. @param {number} at @param {number} to */
const rel = (at, to)=>[0, 8, 16, 24].map(by=>(to - at) >> by & 255);
const memory = new Uint8Array(0x400).fill(0xf4);
/** @param {number} at @param {number[]} bytes */
const put = (at, bytes)=>memory.set(bytes, at - BASE);
// F at 0x1200: inc eax; ret. A at 0x1000: call F; L: dec ecx; jnz L; jmp T.
put(0x1200, [0x40, 0xc3]);
put(0x1000, [0xe8, ...rel(0x1005, 0x1200), 0x49, 0x75, 0xfd, 0xe9, ...rel(0x100d, 0x1300)]);
// B at 0x1100: inc edx; jmp T. T at 0x1300: inc ebx; ret.
put(0x1100, [0x42, 0xe9, ...rel(0x1106, 0x1300)]);
put(0x1300, [0x43, 0xc3]);
/** @param {number} entry */
const at = entry=>formRegion(address=>memory[address - BASE] ?? 0xf4, entry, {});

test('a copy of code is told by what brought it into the region that holds it', ()=>{
    /** @param {...number} entries */
    const told = (...entries)=>{
        const { copies, within, bytes, distinct } = copiesOf(entries.map(at));
        assert.equal(Object.values(copies).reduce((sum, one)=>sum + one.bytes, 0),
            bytes - distinct);
        return { bytes: Object.fromEntries(Object.entries(copies)
            .filter(([, one])=>one.bytes > 0).map(([why, one])=>[why, one.bytes])),
        within: Object.keys(within).filter(why=>within[why] > 0) };
    };
    assert.deepEqual(told(0x1000), { bytes: {}, within: [] });
    assert.deepEqual(told(0x1000, 0x1200), { bytes: { callee: 2 }, within: [] });
    assert.deepEqual(told(0x1000, 0x1100), { bytes: { joined: 2 }, within: [] });
    // The loop's head, where the call comes back to as well: `after` the call.
    assert.deepEqual(told(0x1000, 0x1005), { bytes: { after: 10 }, within: ['after'] });
    assert.deepEqual(told(0x1100, 0x1300), { bytes: { middle: 2 }, within: ['middle'] });
    assert.deepEqual(told(0x1100, 0x1100), { bytes: { again: 8 }, within: [] });
});

test('a second region of an entry is told by what it has other than the first', ()=>{
    const [plain, deeper] = [{ top: 0, form: 'wide' }, { top: 7, form: 'wide' }];
    /** @param {...{ top: number, form: string }} made */
    const again = (...made)=>copiesOf(made.map(()=>at(0x1100)), undefined, made).again;
    assert.deepEqual(again(plain), {});
    assert.deepEqual(again(plain, deeper, { top: 0, form: 'narrow' }, { top: 7, form: '' }), {
        top: { regions: 1, bytes: 8 }, form: { regions: 1, bytes: 8 },
        both: { regions: 1, bytes: 8 } });
});

test('code held once is come to by as many ways between regions as led to its copy', ()=>{
    // How often each block ran, and no other did.
    const ran = new Map([[0x1000, 3], [0x1005, 90], [0x1100, 5], [0x1200, 3], [0x1300, 8]]);
    /** @param {...number} entries */
    const crossed = (...entries)=>Object.fromEntries(Object.entries(
        copiesOf(entries.map(at), ran).copies).filter(([, one])=>one.crossed > 0)
        .map(([why, one])=>[why, one.crossed]));
    // F lives by itself: the three calls go there and come back.
    assert.deepEqual(crossed(0x1000, 0x1200), { callee: 6 });
    // T lives in A, and B's five jumps lead there.
    assert.deepEqual(crossed(0x1000, 0x1100), { joined: 5 });
    // The region at T is B's own code once more: nothing leads out of B for it.
    assert.deepEqual(crossed(0x1100, 0x1300), {});
    assert.deepEqual(crossed(0x1000, 0x1005), {});
});
