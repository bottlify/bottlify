/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRpcFunctions } from './functions.js';
import { guestOver, testAtWidths } from '../common/guest.fixture.js';
import { argBytesOf } from '../../../system/signature.js';

const none = { allocate: ()=>0, free: ()=>{} };

test('a UUID is made random and read back from its braceless spelling', ()=>{
    const memory = new Uint8Array(128);
    const text = '6B29FC40-CA47-1067-B31D-00DD010662DA';
    for (let at = 0; at < text.length; at++)
    {
        memory[64 + at] = text.charCodeAt(at);
    }
    const fns = createRpcFunctions({ guest: guestOver(memory), ...none });
    assert.equal(fns.UuidCreate.handler([0]), 0, 'RPC_S_OK');
    assert.equal(memory[7] >> 4, 4, 'version 4');
    assert.equal(memory[8] >> 6, 2, 'variant 1');
    assert.equal(fns.UuidCreateSequential.handler([0]), 0, 'RPC_S_OK');
    assert.equal(memory[7] >> 4, 1, 'version 1');
    assert.equal(memory[8] >> 6, 2, 'variant 1');
    assert.equal(memory[10] & 1, 1, 'a node that is not an address');
    assert.equal(fns.UuidFromStringA.handler([64, 16]), 0);
    assert.deepEqual([...memory.subarray(16, 32)], [0x40, 0xfc, 0x29, 0x6b, 0x47, 0xca, 0x67, 0x10,
        0xb3, 0x1d, 0x00, 0xdd, 0x01, 0x06, 0x62, 0xda]);
    memory[64 + 8] = 0x58;
    assert.equal(fns.UuidFromStringA.handler([64, 16]), 1705, 'RPC_S_INVALID_STRING_UUID');
    assert.equal(fns.UuidFromStringA.handler([0, 32]), 0, 'NULL is the nil UUID');
    assert.deepEqual([...memory.subarray(32, 48)], new Array(16).fill(0));
});

test('a UUID spelled with COM\'s braces is no UUID string, refused rather than read on', ()=>{
    // InstallShield 11 hands UuidFromStringA "{79896C28-...}"; the reader
    // stopped at a UUID's length, found no terminator and failed the run.
    const memory = new Uint8Array(128);
    const text = '{6B29FC40-CA47-1067-B31D-00DD010662DA}';
    for (let at = 0; at < text.length; at++)
    {
        memory[64 + at] = text.charCodeAt(at);
    }
    memory.fill(0xcc, 16, 32);
    const fns = createRpcFunctions({ guest: guestOver(memory), ...none });
    assert.equal(fns.UuidFromStringA.handler([64, 16]), 1705, 'RPC_S_INVALID_STRING_UUID');
    assert.deepEqual([...memory.subarray(16, 32)], new Array(16).fill(0xcc), 'nothing written');
});

testAtWidths('a UUID is spelled into a string the caller frees with RpcStringFree', pointerSize=>{
    // Wine's rpcrt4 test_UuidFromString: UuidToStringA's string reads back
    // through UuidFromStringA as the same UUID.
    const memory = new Uint8Array(0x400);
    const view = new DataView(memory.buffer);
    /** @type {number[]} */
    const freed = [];
    // A 64-bit process's memory past 4 GiB: the string's pointer is written whole.
    const base = pointerSize === 8 ? 2 ** 32 : 0;
    const guest = guestOver(memory, pointerSize, [], 0, base);
    const fns = createRpcFunctions({
        guest,
        allocate: ()=>base + 0x200,
        free: address=>{
            freed.push(address);
        },
    });
    memory.set([0x40, 0xfc, 0x29, 0x6b, 0x47, 0xca, 0x67, 0x10,
        0xb3, 0x1d, 0x00, 0xdd, 0x01, 0x06, 0x62, 0xda], 0x10);
    assert.equal(argBytesOf(fns.UuidToStringA), 8);
    assert.equal(fns.UuidToStringA.handler([base + 0x10, base + 0x40]), 0, 'RPC_S_OK');
    assert.equal(guest.ptr(base + 0x40), base + 0x200);
    let text = '';
    for (let at = 0x200; memory[at] !== 0; at++)
    {
        text += String.fromCharCode(memory[at]);
    }
    assert.equal(text, '6b29fc40-ca47-1067-b31d-00dd010662da');
    assert.equal(fns.UuidFromStringA.handler([base + 0x200, base + 0x80]), 0);
    assert.deepEqual([...memory.subarray(0x80, 0x90)], [...memory.subarray(0x10, 0x20)]);

    assert.equal(fns.UuidToStringA.handler([0, base + 0x40]), 0, 'NULL is the nil UUID');
    assert.equal(argBytesOf(fns.RpcStringFreeA), 4);
    assert.equal(fns.RpcStringFreeA.handler([base + 0x40]), 0);
    assert.deepEqual(freed, [base + 0x200]);
    assert.equal(guest.ptr(base + 0x40), 0, 'and the pointer is cleared');

    assert.equal(argBytesOf(fns.UuidToStringW), 8);
    assert.equal(argBytesOf(fns.RpcStringFreeW), 4);
    assert.equal(fns.UuidToStringW.handler([base + 0x10, base + 0x40]), 0, 'RPC_S_OK');
    const wide = guest.ptr(base + 0x40);
    let spelled = '';
    for (let at = wide - base; view.getUint16(at, true) !== 0; at += 2)
    {
        spelled += String.fromCharCode(view.getUint16(at, true));
    }
    assert.equal(spelled, '6b29fc40-ca47-1067-b31d-00dd010662da', 'the same spelling in UTF-16');
    assert.equal(argBytesOf(fns.UuidFromStringW), 8);
    assert.equal(fns.UuidFromStringW.handler([wide, base + 0xa0]), 0,
        'the UTF-16 string reads back');
    assert.deepEqual([...memory.subarray(0xa0, 0xb0)], [...memory.subarray(0x10, 0x20)]);
    assert.equal(fns.RpcStringFreeW.handler([base + 0x40]), 0);
    assert.equal(freed.at(-1), wide);
    assert.equal(guest.ptr(base + 0x40), 0);
});

test('sequential UUIDs of one millisecond differ in their time, node and sequence kept', ()=>{
    // A program keys its objects by the time fields of the UUIDs it makes, a
    // few hundred in a millisecond while it loads: made from the clock in
    // milliseconds they were one key, and the objects took one another's place.
    const memory = new Uint8Array(16 * 64);
    const fns = createRpcFunctions({ guest: guestOver(memory), ...none });
    for (let at = 0; at < 64; at++)
    {
        assert.equal(fns.UuidCreateSequential.handler([at * 16]), 0);
    }
    const view = new DataView(memory.buffer);
    const timeOf = (/** @type {number} */ at)=>
        (BigInt(view.getUint16(at * 16 + 6, true) & 0x0fff) << 48n)
        | (BigInt(view.getUint16(at * 16 + 4, true)) << 32n)
        | BigInt(view.getUint32(at * 16, true));
    for (let at = 1; at < 64; at++)
    {
        assert.ok(timeOf(at) > timeOf(at - 1), `the ${at}th later than the one before`);
        assert.deepEqual([...memory.subarray(at * 16 + 8, at * 16 + 16)],
            [...memory.subarray(8, 16)], 'one clock sequence and node');
    }
});

test('the proxy/stub runtime and MIDL\'s stubs are bound in a 32-bit process only', ()=>{
    // Their stub and RPC messages are laid out as a 32-bit process's: a
    // 64-bit proxy/stub DLL finds its imports missing rather than misread.
    /** @param {4 | 8} pointerSize */
    const bound = pointerSize=>createRpcFunctions({
        guest: guestOver(new Uint8Array(64), pointerSize), ...none,
        runtime: /** @type {any} */ ({}), midl: /** @type {any} */ ({}),
    });
    for (const name of ['NdrProxyInitialize', 'NdrClientCall2', 'NdrDllGetClassObject'])
    {
        assert.ok(name in bound(4), `${name} at 32 bits`);
        assert.ok(!(name in bound(8)), `no ${name} at 64 bits`);
    }
    assert.ok('UuidToStringW' in bound(8));
});
