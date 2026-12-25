/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from '../common/guest.fixture.js';
import { pointersOf } from './scan.js';

test('a 64-bit caller\'s variadic address is whole, whatever its low half\'s sign', ()=>{
    const passed = [0x190001000, 0x90001000, 0x140001000, 0xffffffff];
    const guest = guestOver(new Uint8Array(0x100), 8);
    passed.forEach((value, at)=>guest.setPtr(0x20 + at * 8, value));
    const next = pointersOf(guest, 0x20);
    assert.deepEqual(passed.map(()=>next()), passed);
});
