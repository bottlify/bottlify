/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOleaccFunctions } from './functions.js';
import { guestOver } from '../common/guest.fixture.js';
import { argBytesOf } from '../../../system/signature.js';

/** @param {4 | 8} [pointerSize] */
function setup(pointerSize = 4){
    const bytes = new Uint8Array(0x100).fill(0xcc);
    /** @type {string[]} */
    const said = [];
    const fns = createOleaccFunctions({
        guest: guestOver(bytes, pointerSize),
        divergence: api=>said.push(api),
    });
    return { bytes, said, fns };
}

test('the calls MFC links are there, and fail the documented way when reached', ()=>{
    // An installer's MFC helper library would not load without them.
    const { bytes, said, fns } = setup();
    assert.equal(fns.CreateStdAccessibleObject.handler([0x10042, -4, 0x40, 0x80]) >>> 0,
        0x80004001);
    assert.deepEqual([...bytes.subarray(0x80, 0x84)], [0, 0, 0, 0], 'no interface handed out');
    assert.equal(fns.CreateStdAccessibleObject.handler([0x10042, -4, 0x40, 0]) >>> 0, 0x80070057);
    assert.ok(fns.LresultFromObject.handler([0x40, 0, 0x90]) < 0);
    assert.deepEqual(said, ['CreateStdAccessibleObject', 'LresultFromObject'], 'and says so');
    assert.equal(argBytesOf(fns.CreateStdAccessibleObject), 16);
    assert.equal(argBytesOf(fns.LresultFromObject), 12);
});

test('in a 64-bit process the NULL interface is written at eight bytes', ()=>{
    const { bytes, fns } = setup(8);
    assert.equal(fns.AccessibleObjectFromWindow.handler([0x10042, -4, 0x40, 0x80]) >>> 0,
        0x80004001);
    assert.deepEqual([...bytes.subarray(0x80, 0x88)], [0, 0, 0, 0, 0, 0, 0, 0]);
    assert.equal(fns.CreateStdAccessibleObject.handler([0x10042, -4, 0x40, 0x90]) >>> 0,
        0x80004001);
    assert.deepEqual([...bytes.subarray(0x90, 0x98)], [0, 0, 0, 0, 0, 0, 0, 0]);
});
