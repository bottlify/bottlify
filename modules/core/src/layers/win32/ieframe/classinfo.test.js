/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IID_ITYPEINFO, createClassInfo } from './classinfo.js';
import { guestOver } from '../common/guest.fixture.js';

const CLSID = '{8856F961-340A-11D0-A96B-00C04FD705A2}';

/** The type info of the WebBrowser class in a process of `pointerSize`, its memory from `base`. */
function typeInfoOf(/** @type {4 | 8} */ pointerSize, /** @type {number} */ base){
    const bytes = new Uint8Array(0x4000);
    const guest = guestOver(bytes, pointerSize, [], 0, base);
    let next = 0x100;
    const heap = { allocate: (/** @type {number} */ size)=>{
        const at = base + next;
        next += (size + 15) & ~15;
        return at;
    }, free: ()=>{} };
    const info = createClassInfo({ guest, heap, bstr: ()=>base + 0x3000, sayOnce: ()=>{} })(
        CLSID, 'WebBrowser', 'Web Browser');
    const methods = /** @type {any} */ (info).interfaceFor(IID_ITYPEINFO).methods;
    /** @param {string} name @param {number[]} args */
    const call = (name, args)=>methods.find((/** @type {any} */ m)=>m.name === name)
        .invoke(info, args);
    return { guest, call, out: base + 0x2000 };
}

test('TYPEATTR is laid out at the process\'s width, its pointer out whole past 4 GiB', ()=>{
    // At 32-bit offsets in a 64-bit process the kind was read at 40 where it
    // lies at 44, and the TYPEATTR* out was its address's low dword.
    for (const [pointerSize, base, kindAt] of /** @type {const} */ ([[4, 0, 40], [8, 2 ** 33, 44]]))
    {
        const { guest, call, out } = typeInfoOf(pointerSize, base);
        assert.equal(call('GetTypeAttr', [out]), 0);
        const attr = guest.ptr(out);
        assert.ok(attr >= base && attr < base + 0x2000, `${pointerSize}: the TYPEATTR, whole`);
        assert.equal(guest.guid(attr), CLSID);
        assert.equal(guest.u32(attr + kindAt), 5, `${pointerSize}: TKIND_COCLASS`);
        assert.equal(call('GetDocumentation', [-1, out, out + 16, out + 32, out + 40]), 0);
        assert.equal(guest.ptr(out), base + 0x3000, `${pointerSize}: the name's BSTR whole`);
        assert.equal(guest.u32(out + 32), 0, 'no help context');
    }
});
