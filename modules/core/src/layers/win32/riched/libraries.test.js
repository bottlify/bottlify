/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRichedLibraries } from './libraries.js';
import { guestOver } from '../common/guest.fixture.js';
import { argBytesOf } from '../../../system/signature.js';

test('both rich edit libraries are there to load, and text services are refused', ()=>{
    const memory = new Uint8Array(16).fill(0xcc);
    const libraries = createRichedLibraries({ guest: guestOver(memory) });
    assert.deepEqual(Object.keys(libraries), ['RICHED32.DLL', 'RICHED20.DLL']);
    const create = libraries['RICHED20.DLL'].CreateTextServices;
    assert.equal(argBytesOf(create), 12);
    assert.equal(create.handler([0, 0, 4]), 0x80004001);
    assert.deepEqual([...memory.subarray(4, 8)], [0, 0, 0, 0]);
    assert.equal(memory[8], 0xcc);
    assert.equal(create.handler([0, 0, 0]), 0x80070057);
});

test('riched20 names the text services\' interfaces', ()=>{
    // Wine's text services tests, test_IIDs.
    const names = createRichedLibraries({ guest: guestOver(new Uint8Array(4)) })['RICHED20.DLL'];
    const tail = [0x1a5a, 0x11cf];
    assert.deepEqual([names.IID_ITextServices, names.IID_ITextHost, names.IID_ITextHost2]
        .map(({ data })=>{
            const view = new DataView(data().slice().buffer);
            return [view.getUint32(0, true), view.getUint16(4, true), view.getUint16(6, true),
                view.getUint32(12)];
        }), [[0x8d33f740, 0xcf58, 0x11ce, 0x006cadc5], [0x13e670f4, ...tail, 0x00b65ea1],
        [0x13e670f5, ...tail, 0x00b65ea1]]);
});

test('a 64-bit caller\'s IUnknown** is cleared whole', ()=>{
    const memory = new Uint8Array(24).fill(0xcc);
    const libraries = createRichedLibraries({ guest: guestOver(memory, 8) });
    assert.equal(libraries['RICHED20.DLL'].CreateTextServices.handler([0, 0, 8]), 0x80004001);
    assert.deepEqual([...memory.subarray(8, 16)], [0, 0, 0, 0, 0, 0, 0, 0]);
    assert.equal(memory[16], 0xcc);
});
