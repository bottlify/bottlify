/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCrypt32Functions } from './functions.js';
import { guestOver } from '../common/guest.fixture.js';

const ERROR_INVALID_PARAMETER = 87;
const NTE_BAD_DATA = 0x80090005;

const IN = 0x100;
const OUT = 0x110;
const BACK = 0x120;
const ENTROPY = 0x130;
const DESCRIPTION_OUT = 0x140;
const DESCRIPTION = 0x200;
const DATA = 0x300;
const SALT = 0x380;

/**
 * The data protection calls over a guest whose memory begins at `base`.
 *
 * @param {4 | 8} [pointerSize] @param {number} [base]
 */
function setup(pointerSize = 4, base = 0){
    const bytes = new Uint8Array(0x10000);
    const view = new DataView(bytes.buffer);
    const guest = guestOver(bytes, pointerSize, [], 0, base);
    /** @type {number[]} */
    const errors = [];
    let next = base + 0x4000;
    const fns = createCrypt32Functions({
        guest,
        setLastError: code=>errors.push(code),
        localAlloc: size=>{
            const at = next;
            next += (size + 15) & ~15;
            return at;
        },
    });
    /**
     * A DATA_BLOB at `at`, its pointer at the width.
     *
     * @param {number} at @param {number} address @param {Uint8Array} data
     */
    const blob = (at, address, data)=>{
        guest.setBytes(base + address, data);
        guest.set32(base + at, data.length);
        guest.setPtr(base + at + pointerSize, base + address);
    };
    /** @param {number} at */
    const readBlob = at=>guest.snapshot(guest.ptr(base + at + pointerSize), guest.u32(base + at));
    /** @param {number} at @param {string} text */
    const wide = (at, text)=>guest.writeWide(base + at, text);
    return { bytes, view, guest, errors, fns, blob, readBlob, wide };
}

test('CryptUnprotectData gives back what CryptProtectData sealed, with its description', ()=>{
    const { view, fns, blob, readBlob, wide, errors } = setup();
    const secret = new TextEncoder().encode('password');
    blob(IN, DATA, secret);
    blob(ENTROPY, SALT, new Uint8Array([1, 2, 3]));
    wide(DESCRIPTION, 'login');
    assert.equal(fns.CryptProtectData.handler([IN, DESCRIPTION, ENTROPY, 0, 0, 0, OUT]), 1);
    assert.notDeepEqual(readBlob(OUT), secret, 'the blob is not the plain data');

    assert.equal(fns.CryptUnprotectData.handler([OUT, DESCRIPTION_OUT, ENTROPY, 0, 0, 0, BACK]), 1);
    assert.deepEqual(readBlob(BACK), secret);
    const description = view.getUint32(DESCRIPTION_OUT, true);
    const units = [];
    for (let at = description; view.getUint16(at, true) !== 0; at += 2)
    {
        units.push(view.getUint16(at, true));
    }
    assert.equal(String.fromCharCode(...units), 'login');
    assert.deepEqual(errors, []);
});

test('CryptUnprotectData refuses the wrong entropy, or bytes not a blob, with NTE_BAD_DATA', ()=>{
    const { fns, blob, errors } = setup();
    blob(IN, DATA, new Uint8Array([9, 9]));
    blob(ENTROPY, SALT, new Uint8Array([1]));
    assert.equal(fns.CryptProtectData.handler([IN, 0, ENTROPY, 0, 0, 0, OUT]), 1);
    assert.equal(fns.CryptUnprotectData.handler([OUT, 0, 0, 0, 0, 0, BACK]), 0);
    assert.equal(fns.CryptUnprotectData.handler([IN, 0, 0, 0, 0, 0, BACK]), 0);
    assert.deepEqual(errors, [NTE_BAD_DATA, NTE_BAD_DATA]);
});

test('a NULL input or output blob is ERROR_INVALID_PARAMETER', ()=>{
    const { fns, blob, errors } = setup();
    blob(IN, DATA, new Uint8Array([1]));
    assert.equal(fns.CryptProtectData.handler([0, 0, 0, 0, 0, 0, OUT]), 0);
    assert.equal(fns.CryptProtectData.handler([IN, 0, 0, 0, 0, 0, 0]), 0);
    assert.equal(fns.CryptUnprotectData.handler([IN, 0, 0, 0, 0, 0, 0]), 0);
    assert.deepEqual(errors, [ERROR_INVALID_PARAMETER, ERROR_INVALID_PARAMETER,
        ERROR_INVALID_PARAMETER]);
});

test('in a 64-bit process a DATA_BLOB\'s pointer and the description are written whole', ()=>{
    // Past 4 GiB, where an address cut to its low dword reaches nothing.
    const base = 2 ** 32 + 0x10000;
    const { guest, fns, blob, readBlob, wide, errors } = setup(8, base);
    const secret = new TextEncoder().encode('password');
    blob(IN, DATA, secret);
    wide(DESCRIPTION, 'login');
    assert.equal(fns.CryptProtectData.handler([base + IN, base + DESCRIPTION, 0, 0, 0, 0,
        base + OUT]), 1);
    assert.equal(fns.CryptUnprotectData.handler([base + OUT, base + DESCRIPTION_OUT, 0, 0, 0, 0,
        base + BACK]), 1);
    assert.deepEqual(readBlob(BACK), secret);
    assert.equal(guest.wstr(guest.ptr(base + DESCRIPTION_OUT)), 'login');
    assert.deepEqual(errors, []);
});
