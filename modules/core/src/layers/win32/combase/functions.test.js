/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCombaseFunctions } from './functions.js';
import { guestOver } from '../common/guest.fixture.js';

/** @param {4 | 8} [pointerSize] @param {number} [origin]  where memory begins */
function setup(pointerSize = 4, origin = 0){
    const memory = new Uint8Array(0x10000);
    const view = new DataView(memory.buffer);
    let next = origin + 0x8000;
    /** @type {number[]} */
    const freed = [];
    const fns = createCombaseFunctions({
        guest: guestOver(memory, pointerSize, [], 0, origin),
        allocate: bytes=>{
            const at = next;
            next += (bytes + 15) & ~15;
            return at;
        },
        free: address=>freed.push(address),
    });
    /** @param {number} at @param {string} text */
    const wide = (at, text)=>{
        [...text, '\0'].forEach((ch, i)=>view.setUint16(at + i * 2, ch.charCodeAt(0), true));
        return at;
    };
    /** @param {number} at @param {number} length */
    const read = (at, length)=>String.fromCharCode(...Array.from({ length },
        (_, i)=>view.getUint16(at + i * 2, true)));
    return { fns, view, wide, read, freed };
}

test('the runtime starts once per apartment kind, and no class of it is registered', ()=>{
    const { fns, view } = setup();
    assert.equal(fns.RoInitialize.handler([1]), 0, 'S_OK');
    assert.equal(fns.RoInitialize.handler([1]), 1, 'S_FALSE: already');
    assert.equal(fns.RoInitialize.handler([0]) >>> 0, 0x80010106, 'RPC_E_CHANGED_MODE');
    view.setUint32(0x100, 0xdead, true);
    assert.equal(fns.RoGetActivationFactory.handler([0x200, 0x300, 0x100]) >>> 0, 0x80040154);
    assert.equal(view.getUint32(0x100, true), 0, 'the out pointer cleared');
    fns.RoUninitialize.handler();
    fns.RoUninitialize.handler();
    assert.equal(fns.RoInitialize.handler([0]), 0, 'stopped: another kind may start it');
});

test('a string is made, read and deleted; a reference is the caller\'s own', ()=>{
    const { fns, view, wide, read, freed } = setup();
    wide(0x200, 'Windows.UI');
    assert.equal(fns.WindowsCreateString.handler([0x200, 10, 0x100]), 0);
    const string = view.getUint32(0x100, true);
    assert.equal(fns.WindowsGetStringLen.handler([string]), 10);
    const text = fns.WindowsGetStringRawBuffer.handler([string, 0x104]);
    assert.equal(read(text, 10), 'Windows.UI');
    assert.equal(view.getUint16(text + 20, true), 0, 'terminated');
    assert.equal(view.getUint32(0x104, true), 10);
    assert.equal(fns.WindowsDeleteString.handler([string]), 0);
    assert.deepEqual(freed, [string]);

    assert.equal(fns.WindowsCreateStringReference.handler([0x200, 10, 0x400, 0x100]), 0);
    const reference = view.getUint32(0x100, true);
    assert.equal(reference, 0x400, 'the caller\'s header');
    assert.equal(fns.WindowsGetStringRawBuffer.handler([reference, 0]), 0x200, 'over its text');
    fns.WindowsDeleteString.handler([reference]);
    assert.equal(freed.length, 1, 'a reference is not freed');
    assert.equal(fns.WindowsCreateStringReference.handler([0x200, 4, 0x400, 0x100]) >>> 0,
        0x80070057, 'text not terminated where the length ends');

    assert.equal(fns.WindowsCreateString.handler([0, 0, 0x100]), 0);
    assert.equal(view.getUint32(0x100, true), 0, 'the empty string is NULL');
    assert.equal(fns.WindowsIsStringEmpty.handler([0]), 1);
    const empty = fns.WindowsGetStringRawBuffer.handler([0, 0x104]);
    assert.notEqual(empty, 0, 'whose text is an empty string, not NULL');
    assert.equal(view.getUint32(0x104, true), 0);
});

test('past 4 GiB a 64-bit process\'s HSTRING, its header and its text are whole', ()=>{
    const origin = 2 ** 32 + 0x100000;
    const { fns, view, wide, read } = setup(8, origin);
    wide(0x200, 'Windows.UI');
    view.setUint32(0x104, 0xffffffff, true);
    assert.equal(fns.WindowsCreateString.handler([origin + 0x200, 10, origin + 0x100]), 0);
    const string = view.getUint32(0x100, true) + view.getUint32(0x104, true) * 2 ** 32;
    assert.ok(string > 2 ** 32, 'HSTRING, eight bytes');
    const text = fns.WindowsGetStringRawBuffer.handler([string, 0]);
    assert.equal(read(text - origin, 10), 'Windows.UI');
    view.setUint32(0x10c, 0xffffffff, true);
    assert.equal(fns.WindowsCreateStringReference.handler([origin + 0x200, 10, origin + 0x400,
        origin + 0x108]), 0);
    assert.equal(view.getUint32(0x108, true) + view.getUint32(0x10c, true) * 2 ** 32,
        origin + 0x400, 'the header, as the HSTRING');
    assert.equal(fns.WindowsGetStringRawBuffer.handler([origin + 0x400, 0]), origin + 0x200,
        'its text\'s pointer at 16, whole');
});
