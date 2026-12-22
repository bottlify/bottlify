/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver, testAtWidths } from '../common/guest.fixture.js';
import { OBJ_OPENIF, nativeNameOf, readObjectAttributes } from './object-attributes.js';
import { createNamedObjects } from './named-objects.js';

test('a Win32 name lives in its session\'s object directory, or the global one', ()=>{
    // MSDN "Kernel object namespaces": Global\ is \BaseNamedObjects, Local\ and
    // a bare name the session's own.
    assert.equal(nativeNameOf('wine_test', 1), '\\Sessions\\1\\BaseNamedObjects\\wine_test');
    assert.equal(nativeNameOf('Local\\a', 1), '\\Sessions\\1\\BaseNamedObjects\\a');
    assert.equal(nativeNameOf('Global\\b', 1), '\\BaseNamedObjects\\b');
});

test('the native path and the Win32 name are each other\'s way back', ()=>{
    const { keyOf } = createNamedObjects();
    for (const name of ['wine_test', 'Some Mutex'])
    {
        const native = nativeNameOf(name, 1);
        const given = { root: 0, name: native, attributes: 0, security: 0, invalid: 0 };
        assert.equal(keyOf(given, 'event'), name);
    }
});

test('an empty name with no buffer is read as empty, its buffer never touched', ()=>{
    const memory = new Uint8Array(0x100);
    const view = new DataView(memory.buffer);
    view.setUint32(0x10, 24, true);
    // ObjectName: a UNICODE_STRING of length 0 whose Buffer is NULL.
    view.setUint32(0x18, 0x40, true);
    const guest = guestOver(memory);
    const read = readObjectAttributes({ ...guest, text: (at, wide, limit, counted)=>{
        assert.notEqual(at, 0, 'nothing read through the NULL buffer');
        return guest.text(at, wide, limit, counted);
    } }, 0x10);
    assert.equal(read?.name, '');
    assert.equal(read?.invalid, 0);
});

testAtWidths('the structure is laid out at the width of the process it is read in', width=>{
    const memory = new Uint8Array(0x200);
    const guest = guestOver(memory, width);
    const [OBJECT, NAME, TEXT] = [0x20, 0x80, 0x100];
    const path = '\\BaseNamedObjects\\it';
    guest.set32(OBJECT, 6 * width);
    guest.setPtr(OBJECT + width, 0x44);
    guest.setPtr(OBJECT + 2 * width, NAME);
    guest.set32(OBJECT + 3 * width, OBJ_OPENIF);
    guest.setPtr(OBJECT + 4 * width, 0x180);
    guest.set16(NAME, path.length * 2);
    guest.setPtr(NAME + width, TEXT);
    guest.setText(TEXT, path, true);
    assert.deepEqual(readObjectAttributes(guest, OBJECT),
        { root: 0x44, name: path, attributes: OBJ_OPENIF, security: 0x180, invalid: 0 });
    // The other width's Length is no structure of this one's.
    guest.set32(OBJECT, 6 * (12 - width));
    assert.equal(readObjectAttributes(guest, OBJECT)?.invalid, 0xc000000d);
});
