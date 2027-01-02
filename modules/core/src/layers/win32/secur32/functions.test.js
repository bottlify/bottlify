/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from '../common/guest.fixture.js';
import { createNcryptFunctions, createSecur32Functions } from './functions.js';
import { COMPUTER_NAME } from '../kernel32/drives.js';
import { argBytesOf } from '../../../system/signature.js';

const SEC_E_INVALID_HANDLE = 0x80090301 | 0;
const SEC_E_SECPKG_NOT_FOUND = 0x80090305 | 0;

/** @param {4 | 8} [pointerSize] */
function machine(pointerSize = 4){
    const memory = new Uint8Array(0x1000);
    const view = new DataView(memory.buffer);
    /** @type {number[]} */
    const errors = [];
    /** The exports asked for by address, in turn. @type {string[]} */
    const placed = [];
    const host = {
        guest: guestOver(memory, pointerSize),
        /** @param {number} code */
        setLastError: code=>errors.push(code),
        allocate: ()=>0x800,
        addressOf: (/** @type {string} */ name)=>placed.push(name) * 0x10,
    };
    // Every export takes the whole argument array, as the bridge hands it over.
    return { memory, view, errors, placed, guest: host.guest, sspi: /** @type {any} */ (createSecur32Functions(host)),
        ncrypt: /** @type {any} */ (createNcryptFunctions(host)) };
}

test('no security package: no credentials, so every context call is an invalid handle', ()=>{
    // What a machine whose packages are all disabled answers; a program that
    // offers a system TLS or a proxy sign-in falls back on these codes.
    const { view, sspi } = machine();
    view.setUint32(0x200, 0xdead, true);
    assert.equal(argBytesOf(sspi.AcquireCredentialsHandleW), 36);
    assert.equal(sspi.AcquireCredentialsHandleW.handler([]), SEC_E_SECPKG_NOT_FOUND);
    assert.equal(argBytesOf(sspi.InitializeSecurityContextA), 48);
    assert.equal(sspi.InitializeSecurityContextA.handler([]), SEC_E_INVALID_HANDLE);
    assert.equal(sspi.DecryptMessage.handler([]), SEC_E_INVALID_HANDLE);
    assert.equal(sspi.QuerySecurityPackageInfoW.handler([0x100, 0x200]), SEC_E_SECPKG_NOT_FOUND);
    assert.equal(view.getUint32(0x200, true), 0xdead, 'no record, and its place left as it was');
    view.setUint32(0x300, 7, true);
    assert.equal(sspi.EnumerateSecurityPackagesW.handler([0x300, 0x304]), 0);
    assert.deepEqual([view.getUint32(0x300, true), view.getUint32(0x304, true)], [0, 0]);
    assert.equal(sspi.FreeContextBuffer.handler([0]), 0);
});

test('GetUserNameEx gives a local account\'s two names and maps no other', ()=>{
    const { memory, view, errors, sspi } = machine();
    const wanted = `${COMPUTER_NAME}\\User`;
    view.setUint32(0x100, 4, true);
    assert.equal(sspi.GetUserNameExW.handler([2, 0x200, 0x100]), 0);
    assert.equal(errors.at(-1), 234, 'ERROR_MORE_DATA');
    assert.equal(view.getUint32(0x100, true), wanted.length + 1, 'with its terminator');
    assert.equal(sspi.GetUserNameExW.handler([2, 0x200, 0x100]), 1);
    assert.equal(view.getUint32(0x100, true), wanted.length, 'without it');
    const written = memory.subarray(0x200, 0x200 + wanted.length * 2);
    assert.equal(new TextDecoder('utf-16le').decode(written), wanted);
    view.setUint32(0x100, 64, true);
    assert.equal(sspi.GetUserNameExA.handler([3, 0x300, 0x100]), 1);
    assert.equal(String.fromCharCode(...memory.subarray(0x300, 0x304)), 'User');
    // NameUserPrincipal: an account in no domain has none.
    assert.equal(sspi.GetUserNameExA.handler([8, 0x300, 0x100]), 0);
    assert.equal(errors.at(-1), 1332, 'ERROR_NONE_MAPPED');
});

test('the local authority connects and knows no package to log on through', ()=>{
    const { view, sspi } = machine();
    assert.equal(sspi.LsaConnectUntrusted.handler([0x100]), 0);
    const handle = view.getUint32(0x100, true);
    assert.notEqual(handle, 0);
    assert.equal(argBytesOf(sspi.LsaLogonUser), 56);
    assert.equal(sspi.LsaLogonUser.handler([]), 0xc00000fe | 0, 'STATUS_NO_SUCH_PACKAGE');
    assert.equal(sspi.LsaDeregisterLogonProcess.handler([handle]), 0);
    assert.equal(sspi.LsaDeregisterLogonProcess.handler([handle]), 0xc0000008 | 0, 'once');
});

test('ncrypt has no storage provider to open and no key behind any handle', ()=>{
    const { view, ncrypt } = machine();
    view.setUint32(0x100, 0xdead, true);
    assert.equal(ncrypt.NCryptOpenStorageProvider.handler([0x100, 0x200, 0]), 0x80090029 | 0,
        'NTE_NOT_SUPPORTED');
    assert.equal(view.getUint32(0x100, true), 0);
    assert.equal(ncrypt.NCryptOpenStorageProvider.handler([0, 0x200, 0]), 0x80090027 | 0);
    assert.equal(argBytesOf(ncrypt.NCryptCreatePersistedKey), 24);
    assert.equal(ncrypt.NCryptImportKey.handler([]), 0x80090026 | 0, 'NTE_INVALID_HANDLE');
});

test('in a 64-bit process the handles and NULL records answered are eight bytes', ()=>{
    const { view, sspi, ncrypt } = machine(8);
    /** @param {number} at */
    const high = at=>{
        view.setUint32(at + 4, 0xffffffff, true);
        return at;
    };
    sspi.EnumerateSecurityPackagesW.handler([0x300, high(0x208)]);
    sspi.LsaConnectUntrusted.handler([high(0x210)]);
    ncrypt.NCryptOpenStorageProvider.handler([high(0x218), 0, 0]);
    for (const at of [0x208, 0x210, 0x218])
    {
        assert.equal(view.getUint32(at + 4, true), 0, `the upper dword at ${at.toString(16)}`);
    }
});

for (const width of /** @type {(4 | 8)[]} */ ([4, 8]))
{
    test(`InitSecurityInterface hands out one table of the library's own calls, ${width * 8}-bit`,
        ()=>{
            const { sspi, guest, placed } = machine(width);
            const table = sspi.InitSecurityInterfaceW.handler([]);
            assert.equal(guest.u32(table), 4);
            // By sspi.h: the contexts' first call is the sixth, after a place kept empty.
            assert.deepEqual([1, 5, 6].map(at=>guest.ptr(table + at * width)), [0x10, 0, 0x50]);
            assert.equal(placed[4], 'InitializeSecurityContextW');
            assert.equal(guest.ptr(table + 28 * width), placed.length * 0x10);
            assert.deepEqual(placed.filter(name=>!sspi[name]), [], 'each of them is exported');
            assert.equal(sspi.InitSecurityInterfaceW.handler([]), table);
            assert.equal(placed.length, 24);
        });
}
