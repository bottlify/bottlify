/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OBJREF_BYTES, OBJREF_CUSTOM_BYTES, beginCustomHeader, decodeObjref, encodeObjref }
    from './objref.js';
import { splitGuestOver } from '../common/guest.fixture.js';
import { parseGuid } from '../../../system/guid.js';

const IID = /** @type {Uint8Array} */ (parseGuid('{8C5E2F10-4B1D-4E7A-9A61-3D2F0C9B7E01}'));

test('an OBJREF is DCOM\'s standard packet, naming the exporter and the object', ()=>{
    const bytes = encodeObjref(IID, { endpoint: 3, object: 0x11 });
    const view = new DataView(bytes.buffer);
    assert.equal(bytes.length, OBJREF_BYTES);
    assert.deepEqual([...bytes.subarray(0, 4)], [0x4d, 0x45, 0x4f, 0x57], "'MEOW'");
    assert.equal(view.getUint32(4, true), 1, 'OBJREF_STANDARD');
    assert.deepEqual([...bytes.subarray(8, 24)], [...IID]);
    assert.equal(view.getUint32(28, true), 1, 'one public reference');
    assert.equal(view.getBigUint64(32, true), 3n, 'the OXID is the exporting process');
    assert.equal(view.getBigUint64(40, true), 0x11n, 'the OID its object');
    assert.deepEqual([view.getUint16(64, true), view.getUint16(66, true)], [2, 1],
        'a binding array of two empty lists');

    assert.deepEqual(decodeObjref(bytes), { iid: IID, reference: { endpoint: 3, object: 0x11 },
        publicRefs: 1 });
});

test('bytes that are not a standard OBJREF are not read as one', ()=>{
    const bytes = encodeObjref(IID, { endpoint: 1, object: 1 });
    assert.equal(decodeObjref(bytes.subarray(0, 40)), null, 'too short');
    const custom = bytes.slice();
    custom[4] = 4;
    assert.equal(decodeObjref(custom), null, 'OBJREF_CUSTOM');
    const signed = bytes.slice();
    signed[0] = 0;
    assert.equal(decodeObjref(signed), null);
});

test('a packet marshaled into a table carries no reference of its own', ()=>{
    const bytes = encodeObjref(IID, { endpoint: 2, object: 5 }, 0);
    assert.equal(new DataView(bytes.buffer).getUint32(28, true), 0);
    assert.equal(decodeObjref(bytes)?.publicRefs, 0);
});

test('a custom OBJREF names the class that unmarshals it and the size of what follows', ()=>{
    const clsid = Uint8Array.from({ length: 16 }, (_, index)=>0xa0 + index);
    const bytes = new Uint8Array(OBJREF_CUSTOM_BYTES).fill(0xcc);
    const at = 0x140000000;
    const guest = splitGuestOver(bytes, 8, [at + 2, at + 16, at + 30, at + 46], at, at);
    beginCustomHeader(guest, at, '{8C5E2F10-4B1D-4E7A-9A61-3D2F0C9B7E01}');
    guest.setBytes(at + 24, clsid);
    assert.equal(guest.u32(at + 44), 0);
    guest.set32(at + 44, 28);
    const view = new DataView(bytes.buffer);
    assert.equal(bytes.length, OBJREF_CUSTOM_BYTES);
    assert.equal(view.getUint32(0, true), 0x574f454d, 'MEOW');
    assert.equal(view.getUint32(4, true), 4, 'OBJREF_CUSTOM');
    assert.deepEqual(bytes.subarray(8, 24), IID);
    assert.deepEqual(bytes.subarray(24, 40), clsid);
    assert.equal(view.getUint32(40, true), 0, 'no extension');
    assert.equal(view.getUint32(44, true), 28);
    assert.equal(decodeObjref(new Uint8Array([...bytes, ...new Uint8Array(28)])), null,
        'which is no standard one');
});
