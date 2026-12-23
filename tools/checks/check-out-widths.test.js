/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * check-out-widths.mjs's judgement of one call and its reading of a signature, and the sweep over
 * a layer of a few exports made for it: that it finds a dword where a pointer goes, whoever wrote
 * the handler. The sweep over every library is the check itself (`npm run check:boundaries`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { judge, rolesOf, sweep } from './check-out-widths.mjs';
import { ARENA, HIGH } from './check-wide-addresses.mjs';

test('an argument is given what its type takes, a place of the pointer\'s width an out', ()=>{
    assert.deepEqual(rolesOf('PSID Sid, LPSTR *StringSid'), { roles: ['sid', 'out'], outs: [1] });
    assert.deepEqual(
        rolesOf('HKEY hKey, LPCWSTR lpSubKey, REGSAM sam, PHKEY phkResult, LPDWORD how'),
        { roles: ['key', 'wide', 'number', 'out', 'length'], outs: [3] });
    assert.deepEqual(rolesOf('HANDLE h, ULONGLONG at, SAFER_LEVEL_HANDLE *level, HRESULT *said'),
        { roles: ['handle', 'number', 'number', 'out', 'buffer'], outs: [3] });
    assert.deepEqual(rolesOf('LPCSTR text', 'OpenThingW').roles, ['wide']);
    assert.deepEqual(rolesOf('void'), { roles: [], outs: [] });
});

test('a predefined key goes out widened by its sign', ()=>{
    const view = buffers();
    view.setBigUint64(0, 0x80000002n, true);
    assert.deepEqual(judge(view, 0, 1, [0], isAddress).cut, [0]);
    view.setBigUint64(0, 0xffffffff80000002n, true);
    assert.deepEqual(judge(view, 0, 1, [0], isAddress).cut, []);
});

/** Two buffers filled with 0xCC. */
const buffers = ()=>{
    const view = new DataView(new ArrayBuffer(0x800));
    new Uint8Array(view.buffer).fill(0xcc);
    return view;
};
const isAddress = (/** @type {number} */ value)=>value === 0x90140010;

test('a place whose low half alone changed is cut, one written whole or not at all is not', ()=>{
    const view = buffers();
    assert.deepEqual(judge(view, 0, 2, [0, 1], isAddress), { written: [], cut: [] });
    view.setUint32(0, 0x104, true);
    view.setBigUint64(0x400, 0x104n, true);
    assert.deepEqual(judge(view, 0, 2, [0, 1], isAddress), { written: [0, 1], cut: [0] });
    // The same dword where a DWORD is asked for.
    assert.deepEqual(judge(view, 0, 2, [1], isAddress), { written: [1], cut: [] });
});

test('an address with 0xCC over it is cut wherever it lies, the filling handed back is not', ()=>{
    const view = buffers();
    view.setUint32(0x18, 0x90140010, true);
    assert.deepEqual(judge(view, 0, 1, [], isAddress).cut, [0]);
    const rounded = buffers();
    rounded.setUint32(0, 0xccccc000, true);
    assert.deepEqual(judge(rounded, 0, 1, [0], isAddress).cut, []);
});

test('the sweep finds a cut by the call, and by the source where no call gets that far', async()=>{
    const window = new Uint8Array(ARENA.offset + ARENA.size);
    const view = new DataView(window.buffer);
    const guest = {
        /** @param {number} at @param {number} value */
        set32: (at, value)=>view.setUint32((at >>> 0) - HIGH, value, true),
        /** @param {number} at @param {number} value */
        setPtr: (at, value)=>view.setBigUint64((at >>> 0) - HIGH, BigInt(value), true),
    };
    const sig = (/** @type {string} */ name)=>`BOOL ${name}(LPCSTR text, void **out)`;
    const layer = /** @type {any} */ ({ base: HIGH, window, libraries: { 'MADE.dll': {
        Whole: { sig: sig('Whole'), handler: (/** @type {number[]} */ [, out])=>{
            guest.setPtr(out, 0x104);
        } },
        Cut: { sig: sig('Cut'), handler: (/** @type {number[]} */ args)=>{
            guest.set32(args[1], 0x104);
        } },
        Refused: { sig: sig('Refused'), handler: (/** @type {number[]} */ [text, out])=>{
            if (text === 0x12345)
            {
                guest.set32(out, 0x104);
            }
        } },
        Structure: { sig: 'BOOL Structure(THING *thing)', handler: (/** @type {number[]} */ [at])=>{
            guest.set32(at + 16, HIGH + ARENA.offset);
        } },
    } } });
    const { cut, unreached, handlers } = await sweep(layer);
    assert.equal(handlers, 4);
    assert.deepEqual([...cut.keys()], ['MADE.dll!Cut', 'MADE.dll!Refused', 'MADE.dll!Structure']);
    assert.deepEqual(unreached, ['MADE.dll!Refused 2']);
});
