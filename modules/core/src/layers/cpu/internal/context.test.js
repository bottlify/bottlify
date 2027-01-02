/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory, RoomRefused } from '@bottlify/cellar';
import {
    BlockContext, THREAD_CONTROL_WORD, THREAD_MXCSR, captureBlockContext, contextStore,
    freshThreadFpu, releaseContext, setContextEflags, setStackOf, setThreadBase, stackOf,
} from './context.js';
import { liesIn } from '../../../system/buffer-now.js';

/** A 32-bit state block's fields, where the engine's own layout puts them. */
const LAYOUT = /** @type {any} */ (Object.freeze({
    bits: 32, regs: 0, eip: 32, previousIp: 36, eflags: 40, flagRecord: 44, x87: 64,
    x87Top: 192, x87Empty: 193, x87Control: 194, x87Status: 196, x87Exact: 198, xmm: 208,
    mxcsr: 336, fsBase: 340, gsBase: -1, counter: 344,
}));

/**
 * A saved context whose block holds a distinct byte everywhere, so a field
 * written where it should not be cannot hide.
 *
 * @param {any} [layout]
 * @returns {import('./context.js').BlockContext}
 */
const context = (layout = LAYOUT)=>new BlockContext(new Uint8Array(512).fill(0x5a), layout);
/** Of a long-mode block, whose first eight registers take sixteen words. */
const LONG = Object.freeze({ ...LAYOUT, bits: 64, eip: 400, previousIp: -1, fsBase: -1,
    gsBase: 408 });

test('a new thread starts with Windows\' floating-point environment, not its creator\'s', ()=>{
    // Wine's thread tests: a thread starts at 0x27f whatever precision the
    // thread that created it set.
    const record = context();
    const view = new DataView(record.block.buffer);
    freshThreadFpu(record);
    assert.equal(THREAD_CONTROL_WORD, 0x27f);
    assert.equal(view.getUint16(LAYOUT.x87Control, true), THREAD_CONTROL_WORD);
    assert.equal(view.getUint16(LAYOUT.x87Status, true), 0);
    assert.equal(record.block[LAYOUT.x87Top], 0);
    assert.equal(record.block[LAYOUT.x87Empty], 0xff, 'every x87 register empty');
    assert.equal(record.block[LAYOUT.x87Exact], 0, 'no quadword held exact');
    assert.ok(record.block.subarray(LAYOUT.xmm, LAYOUT.xmm + 128).every(byte=>byte === 0));
    assert.equal(view.getUint32(LAYOUT.mxcsr, true), THREAD_MXCSR);
    assert.ok(record.block.subarray(LAYOUT.regs, LAYOUT.regs + 32).every(byte=>byte === 0x5a),
        'the rest of the template stays');
});

test('the thread base is part of the context, not the caller of the switch', ()=>{
    const record = context();
    setThreadBase(record, 0x7ffdf000);
    assert.equal(record.fsBase, 0x7ffdf000,
        'FS follows the thread; forgetting it is how a thread reads another thread TEB');
    // Long mode reaches the TEB through GS.
    const long = context(LONG);
    setThreadBase(long, 0x7ffdf000);
    assert.equal(long.gsBase, 0x7ffdf000);
    assert.equal(long.fsBase, 0, 'FS has no base of its own there');
});

test('a saved stack pointer is whole at both widths, a context given back read no more', ()=>{
    const long = context(LONG);
    for (const at of [0x20fefd8, 0x1020fefd8, 0xfffffff8])
    {
        setStackOf(long, at);
        assert.equal(stackOf(long), at);
    }
    setStackOf(long, 0x1020fefd8);
    assert.equal(new DataView(long.block.buffer).getUint32(LAYOUT.regs + 36, true), 1);
    long.block = new Uint8Array(0);
    assert.equal(stackOf(long), 0x20fefd8, 'what its record still has');
    const short = context();
    setStackOf(short, 0xfffffff8);
    assert.equal(stackOf(short), 0xfffffff8);
});

test('the fields of a context are its block, at both widths', ()=>{
    const short = context();
    Object.assign(short, { eip: 0xfffffffe, previousIp: 7, fsBase: 0x7ffde000, gsBase: 9 });
    short.reg32[5] = -2;
    const view = new DataView(short.block.buffer);
    assert.deepEqual([view.getUint32(LAYOUT.eip, true), view.getUint32(LAYOUT.previousIp, true),
        view.getUint32(LAYOUT.fsBase, true), view.getInt32(LAYOUT.regs + 20, true)],
    [0xfffffffe, 7, 0x7ffde000, -2]);
    assert.deepEqual([short.eip, short.previousIp, short.fsBase, short.gsBase],
        [0xfffffffe, 7, 0x7ffde000, 0]);
    const long = context(LONG);
    long.reg32.fill(0);
    Object.assign(long, { eip: 0x7ff612345678, previousIp: 7, fsBase: 9, gsBase: 0x7ffde000 });
    long.reg32[3] = -1;
    const words = new DataView(long.block.buffer);
    assert.equal(words.getBigUint64(LONG.eip, true), 0x7ff612345678n);
    assert.equal(words.getBigUint64(LONG.gsBase, true), 0x7ffde000n);
    assert.equal(words.getBigUint64(LONG.regs + 24, true), 0x5a5a5a5affffffffn, 'its upper half');
    assert.deepEqual([...long.reg32], [0, 0, 0, -1, 0, 0, 0, 0]);
    assert.deepEqual([long.eip, long.previousIp, long.fsBase, long.gsBase, long.reg32.length],
        [0x7ff612345678, 0, 0, 0x7ffde000, 8]);
    // No register's upper half, and nothing past the block's own fields.
    long.eip = -1;
    assert.equal(long.eip, 0xffffffff);
});

test('a context given a flags word whole keeps no arithmetic record beside it', ()=>{
    // The word, and its record of a region's last arithmetic cleared, as the
    // engine's own setter leaves them.
    const record = context();
    const view = new DataView(record.block.buffer);
    setContextEflags(record, 0x403);
    assert.equal(view.getUint32(LAYOUT.eflags, true), 0x403);
    assert.equal(view.getUint32(LAYOUT.flagRecord, true), 0, 'no record: the word says everything');
    assert.equal(view.getUint32(LAYOUT.flagRecord + 4, true), 0x5a5a5a5a,
        'and nothing past it is touched');
});

test('saved registers belong to the run until thread retirement or CPU teardown', async t=>{
    const run = await createMemory({ memory: { hot: 8 << 20 } });
    t.after(()=>run.close());
    const place = t.mock.method(run, 'place');
    const give = t.mock.method(run, 'give');
    const store = contextStore(run, { hold: ()=>assert.fail('unexpected cache lease') });
    const cpu = context();
    const host = { block: ()=>cpu.block, blockLayout: ()=>LAYOUT, haltedFlag: ()=>0,
        captureContext: (/** @type {any} */ into)=>captureBlockContext(host, into) };
    const pending = store.prepare(host);
    const first = store.capture(host);
    assert.equal(first, pending);
    assert.ok(liesIn(first.block, run.memory));
    assert.equal(first.block[18], 0x5a);
    cpu.block[18] = 77;
    const second = store.capture(host);
    assert.notEqual(first.block.byteOffset, second.block.byteOffset);
    assert.equal(first.block[18], 0x5a);
    assert.equal(second.block[18], 77);
    assert.equal(store.capture(host, first), first);
    assert.equal(first.block[18], 77);
    assert.equal(place.mock.callCount(), 2);
    releaseContext(first);
    releaseContext(first);
    assert.equal(give.mock.callCount(), 1);
    assert.throws(()=>store.capture(host, first), /already returned/);
    store.prepare(host);
    store.cancel();
    assert.equal(give.mock.callCount(), 2);
    store.close();
    store.close();
    releaseContext(second);
    assert.equal(give.mock.callCount(), 3);
});

test('refusal never spills a context to private RAM and a failed capture returns its slot', ()=>{
    const host = { block: ()=>new Uint8Array(512), blockLayout: ()=>LAYOUT,
        captureContext: ()=>{ throw new Error('interrupted'); } };
    const refused = contextStore(undefined, { hold: ()=>null });
    assert.throws(()=>refused.capture(host), RoomRefused);
    let returned = 0;
    const store = contextStore(undefined, { hold: ()=>({
        bytes: new Uint8Array(512), release: ()=>returned++,
    }) });
    assert.throws(()=>store.capture(host), /interrupted/);
    store.close();
    assert.equal(returned, 1);
});
