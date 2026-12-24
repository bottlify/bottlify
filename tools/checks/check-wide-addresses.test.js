/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * check-wide-addresses.mjs's judgement of one pair of calls: what the bridge
 * puts into RAX, an answer moved by the bases' distance, and the dwords a call
 * wrote. The sweep over every handler is the check itself (`npm run
 * check:boundaries`); this holds what it calls a difference to what it means.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    HIGH, LOW, cutHandlers, cutsIn, mixedNumbers, raxOf, sameAnswer, writeDifferences,
} from './check-wide-addresses.mjs';

test('RAX is a dword sign-extended, a bigint whole, nothing for no number', ()=>{
    assert.equal(raxOf(0x100000), 0x100000n);
    assert.equal(raxOf(0x90100000), 0xffffffff90100000n);
    assert.equal(raxOf(-1), 0xffffffffffffffffn);
    assert.equal(raxOf(0x90100000n), 0x90100000n);
    assert.equal(raxOf(undefined), null);
    // An address the spec declares (`returns: 'pointer'`) is zero-extended, as the bridge does.
    assert.equal(raxOf(0x90100000, { returns: 'pointer' }), 0x90100000n);
    assert.equal(raxOf(-1, { returns: 'pointer' }), 0xffffffffn);
});

test('an answer pointing into the window may move by the distance, nothing else may', ()=>{
    const distance = BigInt(HIGH - LOW);
    assert.ok(sameAnswer(5n, 5n, LOW, HIGH));
    assert.ok(sameAnswer(BigInt(LOW + 0x40), BigInt(LOW + 0x40) + distance, LOW, HIGH));
    // A pointer past 2 GiB answered as a signed dword is the bug the check is for.
    assert.ok(!sameAnswer(BigInt(LOW + 0x40), raxOf(HIGH + 0x40), LOW, HIGH));
    // A value outside the window does not move.
    assert.ok(!sameAnswer(7n, 7n + distance, LOW, HIGH));
    assert.ok(!sameAnswer(null, 0n, LOW, HIGH));
});

test('a written dword may differ by the distance where it points into the window', ()=>{
    const before = new Uint8Array(16);
    const low = new Uint8Array(16);
    const high = new Uint8Array(16);
    const lowView = new DataView(low.buffer);
    const highView = new DataView(high.buffer);
    // A pointer written into an out-structure, moved with its window.
    lowView.setUint32(0, LOW + 0x10, true);
    highView.setUint32(0, HIGH + 0x10, true);
    assert.deepEqual(writeDifferences(before, low, before, high, LOW, HIGH), []);
    // Its upper dword written signed at the high base.
    highView.setUint32(4, 0xffffffff, true);
    assert.deepEqual(writeDifferences(before, low, before, high, LOW, HIGH), [4]);
    // A count that differs is a difference whatever it is.
    lowView.setUint32(8, 3, true);
    highView.setUint32(8, 4, true);
    assert.deepEqual(writeDifferences(before, low, before, high, LOW, HIGH), [4, 8]);
});

test('a quadword into the window moved by the whole distance past 4 GiB is no difference', ()=>{
    const far = 0x140000000;
    const before = new Uint8Array(24);
    const low = new Uint8Array(24);
    const high = new Uint8Array(24);
    const lowView = new DataView(low.buffer);
    const highView = new DataView(high.buffer);
    // A 64-bit pointer written whole: its upper dword is 0 low and 1 high.
    lowView.setBigUint64(0, BigInt(LOW + 0x10), true);
    highView.setBigUint64(0, BigInt(far + 0x10), true);
    assert.deepEqual(writeDifferences(before, low, before, high, LOW, far), []);
    // Its upper dword written signed is a difference.
    highView.setUint32(4, 0xffffffff, true);
    assert.deepEqual(writeDifferences(before, low, before, high, LOW, far), [4]);
    // A quadword off an 8-byte boundary is judged by its dwords.
    lowView.setBigUint64(12, BigInt(LOW + 0x10), true);
    highView.setBigUint64(12, BigInt(far + 0x10), true);
    assert.deepEqual(writeDifferences(before, low, before, high, LOW, far), [4, 16]);
});

test('what a call did not write is not its own, however the windows had parted', ()=>{
    const lowBefore = Uint8Array.of(1, 0, 0, 0);
    const highBefore = Uint8Array.of(2, 0, 0, 0);
    assert.deepEqual(writeDifferences(lowBefore, Uint8Array.from(lowBefore), highBefore,
        Uint8Array.from(highBefore), LOW, HIGH), []);
});

test('a difference is found wherever in a window it lies, on either side alone', ()=>{
    // Blocks no call touched are passed over whole: a write in the last, or on one side.
    const before = new Uint8Array(3 * 4096 + 8);
    for (const at of [0, 4092, 4096, 8188, 3 * 4096, 3 * 4096 + 4])
    {
        const written = Uint8Array.from(before);
        written[at] = 1;
        assert.deepEqual(writeDifferences(before, written, before, before, LOW, HIGH), [at]);
        assert.deepEqual(writeDifferences(before, before, before, written, LOW, HIGH), [at]);
        assert.deepEqual(writeDifferences(before, written, before, written, LOW, HIGH), []);
    }
});

test('an address may point anywhere in its own window, a value is judged by its low dword', ()=>{
    // Two arenas parted by a call before: each answer inside its own window is right.
    assert.equal(sameAnswer(0x156040n, 0x90160000n, LOW, HIGH, 'address'), true);
    // Zero-extension's fault: an address sign-extended past 2 GiB.
    assert.equal(sameAnswer(0x110000n, 0xffffffff90110000n, LOW, HIGH, 'address'), false);
    // An int computed from an address: sign-extended by its type, as Windows does.
    assert.equal(sameAnswer(0x110000n, 0xffffffff90110000n, LOW, HIGH, 'value'), true);
    assert.equal(sameAnswer(5n, 5n, LOW, HIGH, 'value'), true);
    assert.equal(sameAnswer(5n, 6n, LOW, HIGH, 'value'), false);
});

test('a handler that cuts an address it is handed whole is found by its own source', ()=>{
    // A helper makes both spellings' spec, under no signature comment of its
    // own; one cuts the declared address, the other keeps it.
    const make = (/** @type {boolean} */ keep)=>({
        argBytes: 8, addresses: [1],
        handler: keep ? (/** @type {number[]} */ [, out])=>write(wholeAddress(out))
            : (/** @type {number[]} */ [, out])=>write(out >>> 0),
    });
    const shared = make(false);
    const libraries = {
        'A.dll': { CutA: shared, CutW: shared, Kept: make(true),
            Undeclared: { argBytes: 4, handler: (/** @type {number[]} */ [at])=>at >>> 0 } },
    };
    assert.deepEqual([...cutHandlers(libraries)], [['A.dll!CutA', ['out >>> 0']]],
        'once for a spec under two names; none where nothing is handed whole');
    assert.deepEqual([...cutHandlers(libraries, /Kept/)], []);
});

test('a handler whose helper cuts a pointer-sized integer handed whole is found by its call',
    async()=>{
        const cut = (/** @type {number} */ value)=>value >>> 0;
        const sig = 'BOOL PostIt(HWND hwnd, LPARAM lParam)';
        const libraries = { 'A.dll': {
            Cuts: { sig, handler: (/** @type {number[]} */ [, value])=>cut(value) },
            Late: { sig, handler: async(/** @type {number[]} */ [, value])=>cut(value) },
            Keeps: { sig, handler: (/** @type {number[]} */ [, value])=>(value === 0 ? 0 : 1) },
            Direct: { sig, handler: (/** @type {number[]} */ [, value])=>value | 0 },
            Without: { sig: 'BOOL Close(HWND hwnd)', handler: ()=>1 },
            // A bigint made of every one: right for a pointer, thrown on by a sum of numbers.
            Makes: { sig, handler: (/** @type {number[]} */ [, value])=>{
                const made = /** @type {any} */ (BigInt.asUintN(64, BigInt(value)));
                return Number(value) < 100 ? made + 1 : 1;
            } },
        } };
        const { called, found } = await mixedNumbers(
            /** @type {any} */ ({ base: HIGH, libraries }));
        assert.equal(called, 5);
        assert.deepEqual([...found.keys()], ['A.dll!Cuts', 'A.dll!Late', 'A.dll!Direct',
            'A.dll!Makes']);
        assert.deepEqual([...cutHandlers(libraries)], [['A.dll!Direct', ['value | 0']]]);
    });

/** @param {number} at */
const write = at=>at;
/** @param {number} at */
const wholeAddress = at=>at;

test('a handler\'s own source cut back to a dword, in every form it takes its arguments', ()=>{
    // As `toString` gives it: a type comment first, a method, an async body.
    assert.deepEqual(cutsIn('/** @type {number[]} */ ([path, out])=>{\n'
        + '    if ((out >>> 0) === 0 || !(path >>> 0)) { return 0; }\n'
        + '    // out >>> 0 in a comment is no cut\n'
        + '    return write(out >>> 0, read(path | 0));\n}', [0, 1]), ['path | 0', 'out >>> 0']);
    assert.deepEqual(cutsIn('handler(args){ return read(args[1] >>> 0, args[0] >>> 0); }', [1]),
        ['args[1] >>> 0']);
    assert.deepEqual(cutsIn('async args=>body(args.map(a=>a >>> 0))', [2]),
        ['args.map(a=>a >>> 0)'], 'every argument cut at once');
    assert.deepEqual(cutsIn('([folder, ...rest])=>call(folder, rest.map(value=>value >>> 0))',
        [3]), ['rest.map(value=>value >>> 0)']);
    assert.deepEqual(cutsIn('([folder, ...rest])=>call(folder, rest.map(value=>value >>> 0))',
        [0]), [], 'the declared one is before the rest');
    // Named in the body, and only there.
    assert.deepEqual(cutsIn('args=>{ const [proc, data] = args; return run(proc >>> 0, data); }',
        [0]), ['proc >>> 0']);
    assert.deepEqual(cutsIn('args=>{ const [proc, size] = args; return run(proc, size >>> 0); }',
        [0]), []);
    // A null test, a truth test and a ternary keep the answer.
    assert.deepEqual(cutsIn('([p])=>(p >>> 0 === 0 ? 0 : (p >>> 0) ? read(wholeAddress(p)) : 1)',
        [0]), []);
});
