/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A property set at both widths, its records laid out as the process's compiler lays them:
 * what a program writes by identifier and by name it reads back, the names too.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { processAt } from '../../graphics/seam/wide.fixture.js';
import { createPropertySetFunctions } from './propset.js';
import { STGM } from './storage.js';
import { guestOf, madeBy, oleEnv, slotOf } from './wide-ole.fixture.js';

const VT = { EMPTY: 0, I4: 3, LPWSTR: 31, BLOB: 65, CF: 71 };
const RW = STGM.READWRITE | STGM.SHARE_EXCLUSIVE;
const FORMAT = '{0002E013-0000-0000-C000-000000000046}';

for (const [width, base] of /** @type {[4 | 8, number][]} */ ([[4, 0x90000000],
    [8, 2 ** 32 + 0x20000000]]))
{
    /** An empty property set in a storage, its methods called by name. */
    const propertySet = async()=>{
        const process = processAt(width, base);
        const guest = guestOf(process);
        const { ole, storage } = oleEnv(process);
        const on = await madeBy(process, storage.CreateILockBytesOnHGlobal, 0, 1);
        const file = await madeBy(process, storage.StgCreateDocfileOnILockBytes, on,
            STGM.CREATE | RW, 0);
        const sets = await madeBy(process, /** @type {any} */ (createPropertySetFunctions(ole))
            .StgCreatePropSetStg, file, 0);
        const format = process.allocateFar(16);
        guest.setGuid(format, FORMAT);
        const out = process.allocateFar(width);
        const invoke = async(/** @type {number} */ on_, /** @type {string} */ method,
            /** @type {number[]} */ ...args)=>
            (await process.call(on_, slotOf(process, on_, method), args)) | 0;
        assert.equal(await invoke(sets, 'Create', format, 0, 0, STGM.CREATE | RW, out), 0);
        const set = guest.ptr(out);
        const text = (/** @type {string} */ value)=>{
            const at = process.allocateFar(value.length * 2 + 2);
            guest.writeWide(at, value);
            return at;
        };
        return { process, guest, text, sets,
            set: (/** @type {string} */ method, /** @type {number[]} */ ...args)=>
                invoke(set, method, ...args), invoke };
    };
    const VARIANT_BYTES = width === 8 ? 24 : 16;
    const SPEC_BYTES = 2 * width;
    const bits = `${width * 8}-bit`;

    test(`properties written by identifier and by name read back, ${bits}`, async()=>{
        const { process, guest, text, set, invoke } = await propertySet();
        const [specs, values, read] = [SPEC_BYTES, VARIANT_BYTES, VARIANT_BYTES]
            .map(bytes=>process.allocateFar(4 * bytes));
        [10, 11, 12].forEach((id, index)=>{
            guest.set32(specs + index * SPEC_BYTES, 1);
            guest.set32(specs + index * SPEC_BYTES + width, id);
        });
        guest.setPtr(specs + 3 * SPEC_BYTES + width, text('named'));
        const data = text('blob');
        const clip = process.allocateFar(8 + width);
        guest.set32s(clip, [12, 7]);
        guest.setPtr(clip + 8, data);
        const value = (/** @type {number} */ index)=>values + index * VARIANT_BYTES;
        [VT.LPWSTR, VT.BLOB, VT.CF, VT.I4].forEach((vt, index)=>guest.set16(value(index), vt));
        guest.setPtr(value(0) + 8, text('words'));
        guest.set32(value(1) + 8, 8);
        guest.setPtr(value(1) + 8 + width, data);
        guest.setPtr(value(2) + 8, clip);
        guest.set32(value(3) + 8, 1234);
        assert.equal(await set('WriteMultiple', 4, specs, values, 2), 0);
        guest.fill(read, 0xee, 4 * VARIANT_BYTES);
        assert.equal(await set('ReadMultiple', 4, specs, read), 0);
        const back = (/** @type {number} */ index)=>read + index * VARIANT_BYTES;
        assert.deepEqual([0, 1, 2, 3].map(index=>guest.u16(back(index))),
            [VT.LPWSTR, VT.BLOB, VT.CF, VT.I4]);
        assert.equal(guest.wstr(guest.ptr(back(0) + 8), 64), 'words');
        assert.equal(guest.u32(back(1) + 8), 8);
        const blob = (/** @type {number} */ at)=>[...guest.snapshot(at, 8)];
        assert.deepEqual(blob(guest.ptr(back(1) + 8 + width)), blob(data));
        const copy = guest.ptr(back(2) + 8);
        assert.deepEqual([guest.u32(copy), guest.u32(copy + 4)], [12, 7]);
        assert.deepEqual(blob(guest.ptr(copy + 8)), blob(data));
        assert.equal(guest.u32(back(3) + 8), 1234);

        const out = process.allocateFar(width);
        assert.equal(await set('Enum', out), 0);
        const records = process.allocateFar(4 * (8 + width));
        assert.equal(await invoke(guest.ptr(out), 'Next', 4, records,
            process.allocateFar(4)), 0);
        assert.deepEqual([0, 1, 2, 3].map(index=>{
            const at = records + index * (8 + width);
            const name = guest.ptr(at);
            return [name === 0 ? null : guest.wstr(name, 64), guest.u32(at + width),
                guest.u16(at + width + 4)];
        }), [['named', 2, VT.I4], [null, 10, VT.LPWSTR], [null, 11, VT.BLOB],
            [null, 12, VT.CF]]);
        process.end();
    });

    test(`every name asked for is written, read and deleted, ${bits}`, async()=>{
        const { process, guest, text, set } = await propertySet();
        const [ids, names, read] = [process.allocateFar(8), process.allocateFar(2 * width),
            process.allocateFar(2 * width)];
        guest.set32s(ids, [5, 6]);
        ['five', 'six'].forEach((name, index)=>guest.setPtr(names + index * width, text(name)));
        assert.equal(await set('WritePropertyNames', 2, ids, names), 0);
        assert.equal(await set('ReadPropertyNames', 2, ids, read), 0);
        assert.deepEqual([0, 1].map(index=>guest.wstr(guest.ptr(read + index * width), 64)),
            ['five', 'six']);
        assert.equal(await set('DeletePropertyNames', 2, ids), 0);
        const S_FALSE = 1;
        assert.equal(await set('ReadPropertyNames', 2, ids, read), S_FALSE);
        assert.deepEqual([0, 1].map(index=>guest.ptr(read + index * width)), [0, 0]);
        process.end();
    });
}
