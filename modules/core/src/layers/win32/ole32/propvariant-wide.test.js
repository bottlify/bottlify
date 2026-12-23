/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * PropVariantCopy and PropVariantClear at both widths, everything the value owns above 4 GiB in
 * a 64-bit process: a copy points at blocks of its own with the same content, and clearing it
 * gives every one back.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { processAt } from '../../graphics/seam/wide.fixture.js';
import { VARIANT } from '../common/variant.js';
import { createPropVariantFunctions } from './propvariant.js';
import { guestOf } from './wide-ole.fixture.js';

const VT = { BSTR: 8, UNKNOWN: 13, VARIANT: 12, LPWSTR: 31, RECORD: 36, BLOB: 65, CF: 71, CLSID: 72,
    VECTOR: 0x1000, ARRAY: 0x2000 };
const ADD_REF = 1;
const RELEASE = 2;

for (const [width, base] of /** @type {[4 | 8, number][]} */ ([[4, 0x90000000],
    [8, 2 ** 32 + 0x20000000]]))
{
    const setUp = ()=>{
        const process = processAt(width, base);
        const guest = guestOf(process);
        const PV = VARIANT.at(width);
        /** @type {Set<number>} */
        const live = new Set();
        const allocate = (/** @type {number} */ bytes)=>{
            const at = process.allocateFar(bytes);
            live.add(at);
            return at;
        };
        const free = (/** @type {number} */ at)=>{
            assert.ok(live.delete(at), `0x${at.toString(16)} is freed and is no block`);
            return 1;
        };
        const text = (/** @type {string} */ value)=>{
            const at = process.allocateFar(value.length * 2 + 2);
            [...value, '\0'].forEach((unit, index)=>
                guest.set16(at + index * 2, unit.charCodeAt(0)));
            return at;
        };
        const copyArray = (/** @type {number} */ at, /** @type {number} */ out)=>{
            guest.setPtr(out, allocate(guest.u32(at)));
            return 0;
        };
        const copyString = (/** @type {number} */ at)=>{
            const made = allocate(64);
            guest.copy(made, at, 64);
            return made;
        };
        /** @type {[number, number][]} */
        const called = [];
        const table = createPropVariantFunctions(/** @type {any} */ ({ guest,
            heap: { allocate, free },
            bstr: { free, copy: copyString },
            safeArray: { destroy: free, copy: copyArray },
            call: async(/** @type {number} */ entry, /** @type {number[]} */ [self])=>
                called.push([entry, self]) }));
        const [source, copy] = [process.allocateFar(PV.SIZE), process.allocateFar(PV.SIZE)];
        /** Copies the value at `source`, lets `check` look at the copy, and clears the copy. */
        const copied = async(/** @type {(at: number) => void} */ check)=>{
            assert.equal(await table.PropVariantCopy.handler([copy, source]), 0);
            assert.equal(guest.u16(copy), guest.u16(source));
            check(copy);
            assert.equal(await table.PropVariantClear.handler([copy]), 0);
            assert.deepEqual([...guest.snapshot(copy, PV.SIZE)], Array(PV.SIZE).fill(0));
            assert.equal(live.size, 0, 'the clear gives back every block');
        };
        return { process, guest, PV, text, called, source, copied };
    };
    /**
     * Another block, with the same string in it.
     *
     * @param {any} guest @param {number} at @param {number} original @param {string} value
     */
    const sameText = (guest, at, original, value)=>{
        assert.notEqual(at, original);
        assert.equal(guest.wstr(at, 64), value);
    };
    const bits = `${width * 8}-bit`;

    test(`strings and a CLSID are copied and given back, ${bits}`, async()=>{
        const { process, guest, PV, text, source, copied } = setUp();
        const words = text('words');
        guest.setPtr(source + PV.pvRecord, words);
        for (const vt of [VT.LPWSTR, VT.BSTR])
        {
            guest.set16(source, vt);
            await copied(at=>sameText(guest, guest.ptr(at + PV.pvRecord), words, 'words'));
        }
        const clsid = process.allocateFar(16);
        guest.setGuid(clsid, '{0000000B-0000-0000-C000-000000000046}');
        guest.set16(source, VT.CLSID);
        guest.setPtr(source + PV.pvRecord, clsid);
        await copied(at=>assert.equal(guest.guid(guest.ptr(at + PV.pvRecord)),
            guest.guid(clsid)));
        process.end();
    });

    test(`vectors of strings and of values are copied and given back, ${bits}`, async()=>{
        const { process, guest, PV, text, source, copied } = setUp();
        const words = [text('one'), text('two')];
        guest.set32(source + PV.cElems, 2);
        const pointers = process.allocateFar(2 * width);
        words.forEach((word, index)=>guest.setPtr(pointers + index * width, word));
        guest.set16(source, VT.VECTOR | VT.LPWSTR);
        guest.setPtr(source + PV.pElems, pointers);
        await copied(at=>['one', 'two'].forEach((word, index)=>sameText(guest,
            guest.ptr(guest.ptr(at + PV.pElems) + index * width), words[index], word)));
        const values = process.allocateFar(2 * PV.SIZE);
        words.forEach((word, index)=>{
            guest.set16(values + index * PV.SIZE, VT.LPWSTR);
            guest.setPtr(values + index * PV.SIZE + PV.pvRecord, word);
        });
        guest.set16(source, VT.VECTOR | VT.VARIANT);
        guest.setPtr(source + PV.pElems, values);
        await copied(at=>['one', 'two'].forEach((word, index)=>sameText(guest,
            guest.ptr(guest.ptr(at + PV.pElems) + index * PV.SIZE + PV.pvRecord),
            words[index], word)));
        process.end();
    });

    test(`a blob, clipboard data and an array are copied and given back, ${bits}`, async()=>{
        const { process, guest, PV, text, source, copied } = setUp();
        const data = text('data');
        guest.set16(source, VT.BLOB);
        guest.set32(source + PV.cElems, 10);
        guest.setPtr(source + PV.pElems, data);
        await copied(at=>sameText(guest, guest.ptr(at + PV.pElems), data, 'data'));
        // CLIPDATA: its size counts the format, and its pointer is at 8 at either width.
        const clip = process.allocateFar(8 + width);
        guest.set32(clip, 14);
        guest.setPtr(clip + 8, data);
        guest.set16(source, VT.CF);
        guest.setPtr(source + PV.pvRecord, clip);
        await copied(at=>sameText(guest, guest.ptr(guest.ptr(at + PV.pvRecord) + 8), data,
            'data'));
        guest.set16(source, VT.VECTOR | VT.CF);
        guest.set32(source + PV.cElems, 1);
        guest.setPtr(source + PV.pElems, clip);
        await copied(at=>sameText(guest, guest.ptr(guest.ptr(at + PV.pElems) + 8), data, 'data'));
        guest.set16(source, VT.ARRAY | VT.UNKNOWN);
        guest.setPtr(source + PV.pvRecord, clip);
        await copied(at=>assert.notEqual(guest.ptr(at + PV.pvRecord), clip));
        process.end();
    });

    test(`an interface and a record are shared with a reference, ${bits}`, async()=>{
        const { process, guest, PV, source, copied, called } = setUp();
        const [object, methods] = [process.allocateFar(width), process.allocateFar(3 * width)];
        const code = (/** @type {number} */ slot)=>base + 0x1000 + slot * 16;
        guest.setPtr(object, methods);
        [0, ADD_REF, RELEASE].forEach(slot=>guest.setPtr(methods + slot * width, code(slot)));
        for (const [vt, field] of [[VT.UNKNOWN, PV.pvRecord], [VT.RECORD, PV.pRecInfo]])
        {
            guest.set16(source, vt);
            guest.setPtr(source + field, object);
            called.length = 0;
            await copied(at=>assert.equal(guest.ptr(at + field), object));
            assert.deepEqual(called, [[code(ADD_REF), object], [code(RELEASE), object]]);
        }
        process.end();
    });
}
