/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    AVIERR_BADHANDLE, AVIERR_FILEOPEN, AVIERR_UNSUPPORTED, createAvifilFunctions,
} from './functions.js';
import { guestOver } from '../common/guest.fixture.js';
import { argBytesOf } from '../../../system/signature.js';

const make = (/** @type {4 | 8} */ pointerSize = 4)=>{
    const memory = new Uint8Array(64).fill(0xcc);
    const fns = createAvifilFunctions({ guest: guestOver(memory, pointerSize) });
    const dword = (/** @type {number} */ at)=>new DataView(memory.buffer).getUint32(at, true);
    return { fns, memory, dword };
};

test('the error codes are vfw.h\'s MAKE_AVIERR values', ()=>{
    assert.equal(AVIERR_UNSUPPORTED, 0x80044065);
    assert.equal(AVIERR_BADHANDLE, 0x8004406c);
    assert.equal(AVIERR_FILEOPEN, 0x8004406f);
});

test('no file opens: the out pointer is cleared and AVIERR_FILEOPEN answered', ()=>{
    const { fns, dword, memory } = make();
    assert.equal(fns.AVIFileOpenA.handler([8, 0x100, 0x1001, 0]), AVIERR_FILEOPEN);
    assert.equal(dword(8), 0);
    assert.equal(memory[12], 0xcc, 'only the pointer is written');
    assert.equal(fns.AVIFileOpenW.handler([0, 0x100, 0, 0]), AVIERR_FILEOPEN,
        'a null out pointer is not written');
    assert.equal(argBytesOf(fns.AVIFileOpenA), 16);
});

test('calls on a file or stream nobody holds fail without writing past their outputs', ()=>{
    const { fns, dword } = make();
    assert.equal(fns.AVIFileCreateStreamA.handler([0, 16, 0]), AVIERR_BADHANDLE);
    assert.equal(dword(16), 0);
    assert.equal(fns.AVIStreamWrite.handler([0, 0, 1, 0, 0, 0, 20, 24]), AVIERR_BADHANDLE);
    assert.equal(dword(20), 0);
    assert.equal(dword(24), 0);
    assert.equal(argBytesOf(fns.AVIStreamWrite), 32);
    assert.equal(fns.AVIMakeCompressedStream.handler([28, 0, 0, 0]), AVIERR_UNSUPPORTED);
    assert.equal(dword(28), 0);
    assert.equal(fns.AVIFileRelease.handler(), 0);
    assert.equal(fns.AVIStreamRelease.handler(), 0);
    assert.equal(fns.AVIFileInit.handler(), 0);
    assert.equal(fns.AVIFileExit.handler(), 0);
});

test('the reading calls a film player links fail as for a stream nobody holds', ()=>{
    const { fns, dword, memory } = make();
    assert.equal(fns.AVIFileGetStream.handler([0, 32, 0x73646976, 0]), AVIERR_BADHANDLE);
    assert.equal(dword(32), 0);
    assert.equal(fns.AVIStreamRead.handler([0, 0, 1, 0, 0, 36, 40]), AVIERR_BADHANDLE);
    assert.equal(dword(36), 0);
    assert.equal(dword(40), 0);
    assert.equal(memory[44], 0xcc, 'nothing past the counts is written');
    assert.equal(argBytesOf(fns.AVIStreamRead), 28);
    assert.equal(fns.AVIFileInfoA.handler(), AVIERR_BADHANDLE);
    assert.equal(fns.AVIStreamInfoA.handler(), AVIERR_BADHANDLE);
    assert.equal(fns.AVIStreamReadFormat.handler(), AVIERR_BADHANDLE);
    assert.equal(fns.AVIStreamStart.handler(), -1);
    assert.equal(fns.AVIStreamLength.handler(), -1);
    assert.equal(fns.AVIStreamGetFrameOpen.handler(), 0);
    assert.equal(fns.AVIStreamGetFrame.handler(), 0);
    assert.equal(fns.AVIStreamGetFrameClose.handler(), AVIERR_BADHANDLE);
    assert.equal(fns.AVISaveOptions.handler(), 0);
    assert.equal(argBytesOf(fns.AVISaveOptions), 20);
});

test('in a 64-bit process an interface out is NULL at eight bytes, a count at four', ()=>{
    const { fns, memory } = make(8);
    assert.equal(fns.AVIFileOpenA.handler([8, 0x100, 0x1001, 0]), AVIERR_FILEOPEN);
    assert.deepEqual([...memory.subarray(8, 16)], [0, 0, 0, 0, 0, 0, 0, 0], 'PAVIFILE');
    assert.equal(fns.AVIStreamRead.handler([0, 0, 1, 0, 0, 24, 32]), AVIERR_BADHANDLE);
    assert.deepEqual([...memory.subarray(24, 29)], [0, 0, 0, 0, 0xcc], 'a LONG');
});
