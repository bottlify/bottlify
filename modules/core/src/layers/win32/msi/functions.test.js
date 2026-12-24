/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMsiFunctions } from './functions.js';
import { decodeAnsi, encodeAnsi } from '../kernel32/locale.js';
import { createHive } from '../advapi32/registry.js';
import { guestOver } from '../common/guest.fixture.js';

/** The msi table over a flat memory, with nothing installed and no package open. */
function setup(/** @type {4 | 8} */ pointerSize = 4){
    const memory = new Uint8Array(0x100000);
    const guest = guestOver(memory, pointerSize);
    let next = 0x80000;
    /** @param {number} address @param {number} max */
    const readCString = (address, max)=>{
        const end = memory.indexOf(0, address);
        if (end < 0 || end - address > max)
        {
            throw new Error(`No NUL within ${max} bytes of 0x${address.toString(16)}`);
        }
        return decodeAnsi(memory.subarray(address, end));
    };
    const fns = /** @type {any} */ (createMsiFunctions(/** @type {any} */ ({
        guest,
        allocate: (/** @type {number} */ size)=>{
            const at = next;
            next += size + 16;
            return at;
        },
        free: ()=>{},
        hive: createHive(),
        callerThread: ()=>null,
        // As the filesystem resolves: an empty path is no path at all.
        fullPath: (/** @type {string} */ path)=>{
            if (path === '')
            {
                throw Object.assign(new Error('An empty path names nothing'),
                    { code: 'INVALID_PATH' });
            }
            return path;
        },
        files: { stat: ()=>null },
    })));
    /** @param {number} at @param {string} text */
    const put = (at, text)=>{
        memory.set(encodeAnsi(`${text}\0`), at);
        return at;
    };
    const view = new DataView(memory.buffer);
    const u32 = (/** @type {number} */ at)=>view.getUint32(at, true);
    /** @param {number} at @param {number} value */
    const setU32 = (at, value)=>view.setUint32(at, value, true);
    return { fns, put, u32, setU32, readCString, guest };
}

test('a record holds a string of any length, as Windows bounds none', ()=>{
    // A script hands over all of a session's properties in one string, far
    // longer than any path; read to a fixed bound, it failed the installation.
    const { fns, put, u32, setU32, readCString } = setup();
    const record = fns.MsiCreateRecord.handler([1]);
    assert.notEqual(record, 0);
    const text = 'INSTALLDIR=C:\\Program Files\\Product;'.repeat(2000);
    assert.ok(text.length > 0x10000);
    assert.equal(fns.MsiRecordSetStringA.handler([record, 1, put(0x1000, text)]), 0);

    const SIZE = 0x40;
    const BUFFER = 0x30000;
    setU32(SIZE, 0);
    fns.MsiRecordGetStringA.handler([record, 1, 0, SIZE]);
    assert.equal(u32(SIZE), text.length, 'its length, asked with no buffer');
    setU32(SIZE, text.length + 1);
    assert.equal(fns.MsiRecordGetStringA.handler([record, 1, BUFFER, SIZE]), 0);
    assert.equal(readCString(BUFFER, 0x100000), text, 'and all of it, read back');
});

test('an installed product is reached through the package the machine kept for it', async()=>{
    const { fns, put, setU32 } = setup();
    const unknown = put(0x1000, '{6D7A2B10-1111-4222-8333-944455556666}');
    const OUT = 0x40;
    assert.equal(await fns.MsiConfigureProductA.handler([unknown, 0, 2]), 1605,
        'ERROR_UNKNOWN_PRODUCT for one the machine has no record of');
    assert.equal(await fns.MsiReinstallProductA.handler([unknown, 0x1]), 1605);
    assert.equal(await fns.MsiConfigureFeatureA.handler([unknown, put(0x2000, 'Main'), 2]),
        1605);
    setU32(OUT, 0);
    assert.equal(await fns.MsiOpenProductA.handler([unknown, OUT]), 1605);
    assert.equal(await fns.MsiConfigureProductA.handler([put(0x3000, 'not a guid'), 0, 2]), 87);
    assert.equal(await fns.MsiConfigureProductA.handler([unknown, 0, 9]), 87,
        'a state that is not one of the four');
    assert.equal(await fns.MsiOpenProductA.handler([unknown, 0]), 87);
});

test('an empty package path is a package that is not there, not a failure of the layer', async()=>{
    // Wine's suminfo and msi tests hand "" where a path goes.
    const { fns, put } = setup();
    const EMPTY = put(0x1000, '');
    const ERROR_INSTALL_PACKAGE_OPEN_FAILED = 1619;
    const ERROR_OPEN_FAILED = 110;
    assert.equal(await fns.MsiGetSummaryInformationA.handler([0, EMPTY, 0, 0x40]),
        1620, 'ERROR_INSTALL_PACKAGE_INVALID');
    assert.equal(await fns.MsiOpenPackageA.handler([EMPTY, 0x40]),
        ERROR_INSTALL_PACKAGE_OPEN_FAILED);
    assert.equal(await fns.MsiOpenDatabaseA.handler([EMPTY, 0, 0x40]), ERROR_OPEN_FAILED);
});

test('in a 64-bit process the external UI handler and its context are kept whole', ()=>{
    // Kept as their low dword, the handler a program set past 4 GiB came back
    // cut as the previous one, and the installer would call through it.
    const { fns, guest } = setup(8);
    const handler = 2 ** 32 + 0x12340;
    assert.equal(fns.MsiSetExternalUIRecord.handler([handler, 0x7, 2 ** 33 + 0x10, 0]), 0);
    assert.equal(fns.MsiSetExternalUIRecord.handler([0, 0, 0, 0x100]), 0);
    assert.equal(guest.ptr(0x100), handler, 'the previous handler, whole');
    assert.equal(fns.MsiSetExternalUIW.handler([handler, 0x7, 2 ** 33 + 0x10]), 0);
    assert.equal(fns.MsiSetExternalUIW.handler([0, 0, 0]), handler, 'and returned whole');
});

test('a transaction\'s event is cleared as the handle it is, eight bytes in a 64-bit process', ()=>{
    for (const pointerSize of /** @type {const} */ ([4, 8]))
    {
        const { fns, put, u32, guest } = setup(pointerSize);
        const name = put(0x1000, 'batch');
        guest.fill(0x68, 0xff, 32);
        assert.equal(fns.MsiBeginTransactionA.handler([name, 0, 0x60, 0x68]), 0);
        assert.equal(fns.MsiJoinTransaction.handler([u32(0x60), 0, 0x78]), 0);
        const past = pointerSize === 8 ? 0 : 0xffffffff;
        assert.deepEqual([0x68, 0x6c, 0x70, 0x78, 0x7c, 0x80].map(u32),
            [0, past, 0xffffffff, 0, past, 0xffffffff]);
    }
});

test('no function answers an installation done where there was no memory for it', ()=>{
    const { fns } = setup();
    assert.equal(fns.MsiInstallProductW.noRoom, 14, 'ERROR_OUTOFMEMORY');
    assert.equal(fns.MsiQueryProductStateA.noRoom, -1, 'INSTALLSTATE_UNKNOWN');
    assert.equal(fns.MsiEvaluateConditionW.noRoom, 3, 'MSICONDITION_ERROR');
    assert.equal(fns.MsiCreateRecord.noRoom, 0, 'no handle');
    assert.equal(fns.MsiGetLanguage.noRoom, undefined);
});
