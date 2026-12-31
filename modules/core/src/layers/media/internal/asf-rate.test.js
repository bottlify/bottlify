/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { asfRate } from './asf-rate.js';

test('ASF video cadence ignores other streams, holds and unavailable pages', ()=>{
    const bytes = new Uint8Array(262 + 8 * 64);
    const v = new DataView(bytes.buffer);
    /** @param {number} offset @param {number} value */
    const put = (offset, value)=>v.setUint32(offset, value, true);
    put(0, 0x75b22630);
    put(16, 212);
    put(30, 0x8cabdca1);
    put(46, 104);
    put(122, 64);
    put(126, 64);
    put(134, 0xb7dc0791);
    put(150, 78);
    put(158, 0xbc19efc0);
    bytes[206] = 2;
    put(212, 0x75b22636);
    [0, 40, 80, 95, 120, 600, 640, 680].forEach((time, index)=>{
        const at = 262 + 64 * index;
        bytes[at] = 0x82;
        bytes[at + 4] = 0x5d;
        bytes[at + 11] = time === 95 ? 1 : 0x82;
        bytes[at + 17] = 8;
        put(at + 22, time);
    });
    const file = {
        size: bytes.length,
        /** @param {number} offset @param {Uint8Array} dest */
        read(offset, dest){
            const part = bytes.subarray(offset, offset + 43);
            dest.set(part);
            return part.length;
        },
        close(){},
    };
    assert.equal(asfRate(file), 25);
    assert.equal(asfRate({ ...file, read: ()=>0 }), 0);
    assert.equal(asfRate({ ...file, missing: ()=>[0] }), 0);
    put(126, 128);
    assert.equal(asfRate(file), 0);
    put(46, 0);
    assert.equal(asfRate(file), 0);
});
