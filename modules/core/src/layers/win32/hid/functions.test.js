/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createHidFunctions } from './functions.js';
import { guestOver } from '../common/guest.fixture.js';
import { argBytesOf } from '../../../system/signature.js';

function setup(){
    const bytes = new Uint8Array(0x100);
    /** @type {number[]} */
    const errors = [];
    const fns = createHidFunctions({
        guest: guestOver(bytes),
        setLastError: code=>errors.push(code),
    });
    return { bytes, errors, fns };
}

test('HidD_GetHidGuid writes the HID interface class', ()=>{
    const { bytes, fns } = setup();
    fns.HidD_GetHidGuid.handler([0x10]);
    // {4D1E55B2-F16F-11CF-88CB-001111000030}, as a GUID lies in memory.
    assert.deepEqual([...bytes.subarray(0x10, 0x20)], [0xb2, 0x55, 0x1e, 0x4d, 0x6f, 0xf1, 0xcf,
        0x11, 0x88, 0xcb, 0x00, 0x11, 0x11, 0x00, 0x00, 0x30]);
    fns.HidD_GetHidGuid.handler([0]);
});

test('with no HID device, a call on a device fails as one on a handle that is none', ()=>{
    const { errors, fns } = setup();
    assert.equal(fns.HidD_GetAttributes.handler(), 0);
    assert.equal(fns.HidD_GetPreparsedData.handler(), 0);
    assert.equal(fns.HidD_GetProductString.handler(), 0);
    assert.equal(fns.HidD_SetFeature.handler(), 0);
    assert.deepEqual(errors, [6, 6, 6, 6], 'ERROR_INVALID_HANDLE each time');
    assert.equal(fns.HidP_GetCaps.handler(), 0xc0110001, 'HIDP_STATUS_INVALID_PREPARSED_DATA');
    assert.equal(argBytesOf(fns.HidD_GetProductString), 12);
});

test('every name hid.dll exports that a HID library binds at once resolves, each failing as on a'
    + ' handle that is no device', ()=>{
    const { errors, fns } = setup();
    // SDL's HIDAPI binds these together and takes hid.dll as missing when one does not resolve.
    const names = /** @type {const} */ ([['HidD_GetIndexedString', 16],
        ['HidD_GetPhysicalDescriptor', 12], ['HidD_GetInputReport', 12],
        ['HidD_SetOutputReport', 12], ['HidD_GetNumInputBuffers', 8],
        ['HidD_SetNumInputBuffers', 8], ['HidD_FlushQueue', 4]]);
    for (const [name, argBytes] of names)
    {
        assert.equal(argBytesOf(fns[name]), argBytes, name);
        assert.equal(fns[name].handler(), 0, name);
    }
    assert.deepEqual(errors, names.map(()=>6), 'ERROR_INVALID_HANDLE each time');
});

test('the parser refuses data no device parsed, and counts nothing in it', ()=>{
    const { bytes, errors, fns } = setup();
    const before = bytes.slice();
    // Each with the bytes of its arguments, as hidpi.h declares them.
    const refused = /** @type {const} */ ([['HidP_GetCaps', 8], ['HidP_GetButtonCaps', 16],
        ['HidP_GetValueCaps', 16], ['HidP_GetSpecificButtonCaps', 28],
        ['HidP_GetSpecificValueCaps', 28], ['HidP_GetLinkCollectionNodes', 12],
        ['HidP_GetExtendedAttributes', 20], ['HidP_InitializeReportForID', 20],
        ['HidP_GetData', 24], ['HidP_SetData', 24], ['HidP_GetUsages', 32],
        ['HidP_SetUsages', 32], ['HidP_UnsetUsages', 32], ['HidP_GetUsagesEx', 28],
        ['HidP_GetUsageValue', 32], ['HidP_SetUsageValue', 32],
        ['HidP_GetScaledUsageValue', 32], ['HidP_SetScaledUsageValue', 32],
        ['HidP_GetUsageValueArray', 36], ['HidP_SetUsageValueArray', 36]]);
    for (const [name, argBytes] of refused)
    {
        assert.equal(argBytesOf(fns[name]), argBytes, name);
        assert.equal(fns[name].handler(), 0xc0110001, `${name}: INVALID_PREPARSED_DATA`);
    }
    // These two answer a length and not a status: a program makes a list of that many.
    assert.equal(fns.HidP_MaxDataListLength.handler(), 0);
    assert.equal(argBytesOf(fns.HidP_MaxDataListLength), 8);
    assert.equal(fns.HidP_MaxUsageListLength.handler(), 0);
    assert.equal(argBytesOf(fns.HidP_MaxUsageListLength), 12);
    assert.deepEqual([errors, bytes], [[], before], 'no last error, nothing written');
});
