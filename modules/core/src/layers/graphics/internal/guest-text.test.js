/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { portOver } from '../../memory/pointers.fixture.js';
import { splitGuestOver } from '../../win32/common/guest.fixture.js';
import { labelAt, latin1At } from './guest-text.js';

test('counted shader text keeps NUL and C1 bytes across guest pages', ()=>{
    const memory = new Uint8Array(0x43000);
    memory.set([0, 0x80, 0x9f, 0xff], 0xffe);
    const guest = portOver(memory, {
        window(at, n){
            assert.ok((at & 0xfff) + n <= 0x1000);
            return memory.subarray(at, at + n);
        },
    });
    const text = latin1At(guest, 0xffe, 0x40000);
    assert.equal(text.length, 0x40000);
    assert.equal(text.slice(0, 4), String.fromCharCode(0, 0x80, 0x9f, 0xff));
});

test('a label stops before the next region and carries UTF-8 across physical frames', ()=>{
    const memory = new Uint8Array(512);
    const guest = splitGuestOver(memory, 4, [254, 255, 257, 258, 261, 511]);
    const text = '\ufeff€😀\ufeff!';
    memory.set(new TextEncoder().encode(text), 252);
    assert.equal(labelAt(guest, 252, 4096), text.slice(1));
    assert.equal(labelAt(guest, 252, 5), '�');
    memory.set([0x80, 0], 510);
    assert.equal(labelAt(guest, 510, 4096, 'latin1'), '\u0080');
    assert.equal(labelAt(guest, 510, 4096, 'windows-1252'), '€');
    assert.equal(labelAt(guest, 512, 0), '');
});
