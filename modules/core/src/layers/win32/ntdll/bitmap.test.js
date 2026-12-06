/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The RTL_BITMAP routines, as Wine's rtlbitmap test says Windows answers.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBitmapFunctions } from './bitmap.js';
import { IN_PLACE, externalGrowth, guestOver } from '../common/guest.fixture.js';
import { guestWindow } from '../msvcrt/guest-window.fixture.js';

const HEADER = 0x10;
const RUNS = 0x40;
const OUT = 0x30;
const BUFFER = 0x100;
const BITS = 2048;

function machine(){
    const memory = new Uint8Array(0x1000);
    const view = new DataView(memory.buffer);
    const fns = createBitmapFunctions({ guest: guestOver(memory) });
    /** @param {string} name @param {...number} args */
    const call = (name, ...args)=>/** @type {any} */ (fns)[name].handler([HEADER, ...args]);
    call('RtlInitializeBitMap', BUFFER, BITS);
    const buff = memory.subarray(BUFFER, BUFFER + BITS / 8);
    return { memory, view, call, buff, fns };
}

test('initialising writes the header only; all bits go to whole ULONGs', ()=>{
    const { view, call, buff } = machine();
    assert.deepEqual([view.getUint32(HEADER, true), view.getUint32(HEADER + 4, true)],
        [BITS, BUFFER]);
    call('RtlInitializeBitMap', BUFFER, 1);
    call('RtlSetAllBits');
    assert.deepEqual([...buff.subarray(0, 5)], [0xff, 0xff, 0xff, 0xff, 0]);
    buff.fill(0xff);
    call('RtlClearAllBits');
    assert.deepEqual([...buff.subarray(0, 5)], [0, 0, 0, 0, 0xff]);
});

test('all bits of a size the buffer does not have fault where it ends, nothing made for them', ()=>{
    // Windows' memset of the buffer faults at the first byte not there; a
    // host buffer of the header's size first is half a gigabyte for 2^32 bits.
    const { call, view } = machine();
    call('RtlInitializeBitMap', 0xf00, 0xfffffff0);
    for (const name of ['RtlSetAllBits', 'RtlClearAllBits'])
    {
        const { grown, error } = externalGrowth(()=>call(name));
        assert.equal(error?.code, 'GUEST_ACCESS', `${name}: a fault`);
        assert.ok(grown < IN_PLACE, `${name}: ${grown} bytes grown`);
    }
    assert.equal(view.getUint32(HEADER, true), 0xfffffff0, 'the header as it was');
});

test('setting, clearing and testing runs across bytes', ()=>{
    const { call, buff } = machine();
    call('RtlSetBits', 7, 10);
    assert.deepEqual([...buff.subarray(0, 3)], [0x80, 0xff, 1]);
    assert.equal(call('RtlAreBitsSet', 7, 10), 1);
    assert.equal(call('RtlAreBitsSet', 6, 11), 0);
    assert.equal(call('RtlAreBitsSet', 7, 11), 0);
    assert.equal(call('RtlCheckBit', 8), 1);
    call('RtlSetBits', BITS - 1, 1);
    assert.equal(buff[BITS / 8 - 1], 0x80);
    assert.equal(call('RtlNumberOfSetBits'), 11);
    assert.equal(call('RtlNumberOfClearBits'), BITS - 11);
    call('RtlClearBits', 7, 2);
    assert.deepEqual([...buff.subarray(0, 2)], [0, 0xfe]);
    assert.equal(call('RtlAreBitsClear', 7, 2), 1);
});

test('a run set or cleared changes its bits and no other, wherever its ends fall', ()=>{
    const { call, buff } = machine();
    const model = new Uint8Array(BITS);
    let state = 7;
    const next = (/** @type {number} */ below)=>{
        state = (Math.imul(state, 1103515245) + 12345) >>> 0;
        return (state >>> 8) % below;
    };
    for (let round = 0; round < 400; round++)
    {
        const start = next(BITS);
        const count = 1 + next(Math.min(BITS - start, 70));
        const on = next(2) === 1;
        call(on ? 'RtlSetBits' : 'RtlClearBits', start, count);
        model.fill(on ? 1 : 0, start, start + count);
    }
    assert.deepEqual(Array.from({ length: BITS }, (_, n)=>buff[n >> 3] >> (n & 7) & 1),
        [...model]);
});

test('a search goes from the hint round to the start, and can flip what it found', ()=>{
    const { call, buff } = machine();
    buff.fill(0xff);
    call('RtlClearBits', 40, 77);
    assert.equal(call('RtlFindClearBitsAndSet', 77, 50), 40);
    assert.equal(call('RtlAreBitsSet', 40, 77), 1);
    assert.equal(call('RtlFindClearBits', 1, 0) >>> 0, 0xffffffff);
    buff.fill(0);
    call('RtlSetBits', 40, 77);
    assert.equal(call('RtlFindSetBitsAndClear', 77, 0), 40);
    assert.equal(call('RtlAreBitsClear', 40, 77), 1);
});

test('runs: the first ones, or the longest; the next one forward; the longest', ()=>{
    const { call, view, buff } = machine();
    call('RtlSetBits', 7, 19);
    call('RtlSetBits', 101, 3);
    call('RtlSetBits', 1877, 33);
    const runs = (/** @type {number} */ n)=>Array.from({ length: n * 2 },
        (_, i)=>view.getUint32(RUNS + i * 4, true));
    assert.equal(call('RtlFindSetRuns', RUNS, 2, 0), 2);
    assert.deepEqual(runs(2), [7, 19, 101, 3]);
    assert.equal(call('RtlFindSetRuns', RUNS, 2, 1), 2);
    assert.deepEqual(runs(2), [1877, 33, 7, 19]);
    assert.equal(call('RtlFindLongestRunSet', OUT), 33);
    assert.equal(view.getUint32(OUT, true), 1877);
    buff.fill(0);
    assert.equal(call('RtlFindLongestRunSet', OUT), 0);
    // 62 bits, the last byte set: its run stops at the size.
    buff.fill(0, 0, 8);
    buff[7] = 0xff;
    call('RtlInitializeBitMap', BUFFER, 62);
    assert.equal(call('RtlFindNextForwardRunSet', 0, OUT), 6);
    assert.equal(view.getUint32(OUT, true), 56);
});

test('the most and least significant bits of a 64-bit value, -1 for none', ()=>{
    const { fns } = machine();
    assert.equal(fns.RtlFindMostSignificantBit.handler([0, 0x80000000]), 63);
    assert.equal(fns.RtlFindMostSignificantBit.handler([0xffff, 0]), 15);
    assert.equal(fns.RtlFindLeastSignificantBit.handler([0, 0x10]), 36);
    assert.equal(fns.RtlFindLeastSignificantBit.handler([0, 0]), 0xff);
});

test('a 64-bit bitmap past 4 GiB: Buffer pointer-wide at 8, its padding not read or written', ()=>{
    // RTL_BITMAP's Buffer is aligned to the pointer: at 8 in a 64-bit
    // process, after four bytes of padding, and every routine finds the bits
    // through it whole.
    const base = 0x1_4000_0000;
    const memory = new Uint8Array(0x1000);
    const view = new DataView(memory.buffer);
    const fns = /** @type {any} */ (createBitmapFunctions({
        guest: guestWindow(memory, { base, pointerSize: 8 }) }));
    /** @param {number[]} whole  as the bridge hands a 64-bit call's: low dwords, `high` beside */
    const args = whole=>Object.assign(whole.map(v=>v % 2 ** 32),
        { high: whole.map(v=>Math.floor(v / 2 ** 32)) });
    /** @param {string} name @param {...number} rest */
    const call = (name, ...rest)=>fns[name].handler(args([base + HEADER, ...rest]));
    const runs = (/** @type {number} */ n)=>Array.from({ length: n * 2 },
        (_, i)=>view.getUint32(RUNS + i * 4, true));
    view.setUint32(HEADER + 4, 0xdeadbeef, true);
    call('RtlInitializeBitMap', base + BUFFER, 64);
    assert.equal(view.getUint32(HEADER, true), 64);
    assert.equal(view.getUint32(HEADER + 4, true), 0xdeadbeef, 'the padding as it was');
    assert.equal(view.getBigUint64(HEADER + 8, true), BigInt(base + BUFFER));
    const bits = memory.subarray(BUFFER, BUFFER + 8);

    call('RtlSetAllBits');
    assert.deepEqual([...bits], Array(8).fill(0xff));
    assert.equal(call('RtlNumberOfSetBits'), 64);
    call('RtlClearAllBits');
    assert.deepEqual([...bits], Array(8).fill(0));
    assert.equal(call('RtlNumberOfClearBits'), 64);
    call('RtlSetBits', 3, 5);
    assert.equal(bits[0], 0xf8);
    assert.equal(call('RtlAreBitsSet', 3, 5), 1);
    assert.equal(call('RtlAreBitsClear', 8, 56), 1);
    assert.equal(call('RtlCheckBit', 4), 1);
    call('RtlClearBits', 4, 1);
    assert.equal(bits[0], 0xe8);
    assert.equal(call('RtlFindSetBits', 2, 0), 5);
    assert.equal(call('RtlFindClearBits', 3, 0), 0);
    assert.equal(call('RtlFindSetBitsAndClear', 2, 0), 5);
    assert.equal(bits[0], 0x88);
    assert.equal(call('RtlFindClearBitsAndSet', 3, 8), 8);
    assert.equal(bits[1], 0x07);
    assert.equal(call('RtlFindSetRuns', base + RUNS, 4, 0), 2);
    assert.deepEqual(runs(2), [3, 1, 7, 4]);
    assert.equal(call('RtlFindClearRuns', base + RUNS, 1, 1), 1);
    assert.deepEqual(runs(1), [11, 53]);
    assert.equal(call('RtlFindNextForwardRunSet', 4, base + OUT), 4);
    assert.equal(view.getUint32(OUT, true), 7);
    assert.equal(call('RtlFindNextForwardRunClear', 4, base + OUT), 3);
    assert.equal(view.getUint32(OUT, true), 4);
    assert.equal(call('RtlFindLongestRunSet', base + OUT), 4);
    assert.equal(view.getUint32(OUT, true), 7);
    assert.equal(call('RtlFindLongestRunClear', base + OUT), 53);
    assert.equal(view.getUint32(OUT, true), 11);
    assert.equal(view.getUint32(HEADER + 4, true), 0xdeadbeef, 'the padding untouched');
});
