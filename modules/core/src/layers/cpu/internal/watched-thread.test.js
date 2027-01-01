/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { movesUnseen } from './watched-thread.js';

/** @param {number[]} bytes @param {boolean} [long] */
const unseen = (bytes, long = false)=>movesUnseen(at=>bytes[at] ?? 0x90, 0, long);

test('what moves memory past the general registers is told, its prefixes read over', ()=>{
    for (const [name, bytes] of /** @type {[string, number[]][]} */ ([
        ['movsd', [0xa5]], ['rep movsb', [0xf3, 0xa4]], ['movsw', [0x66, 0xa5]],
        ['pop [mem]', [0x8f, 0x05, 0, 0, 0, 0]], ['fld qword', [0xdd, 0x04, 0x24]],
        ['fild qword', [0xdf, 0x2c, 0x24]], ['movq mm0', [0x0f, 0x6f, 0x04, 0x24]],
        ['movups xmm0', [0x0f, 0x10, 0x04, 0x24]], ['movdqu xmm0', [0xf3, 0x0f, 0x6f, 0x04, 0x24]],
        ['movntdqa', [0x66, 0x0f, 0x38, 0x2a, 0x04, 0x24]], ['fxsave', [0x0f, 0xae, 0x04, 0x24]],
        ['vmovups', [0xc5, 0xf8, 0x10, 0x04, 0x24]], ['punpck', [0x0f, 0x62, 0x04, 0x24]]]))
    {
        assert.equal(unseen(bytes), true, name);
        assert.equal(unseen([0x48, ...bytes], true), true, `${name}, REX`);
    }
});

test('what goes by the general registers is not', ()=>{
    for (const [name, bytes] of /** @type {[string, number[]][]} */ ([
        ['mov eax, [esp + 4]', [0x8b, 0x44, 0x24, 4]], ['push [ebp + 4]', [0xff, 0x75, 4]],
        ['call [mem]', [0xff, 0x15, 0, 0, 0, 0]], ['jz', [0x0f, 0x84, 0, 0, 0, 0]],
        ['movzx', [0x0f, 0xb6, 0x04, 0x24]], ['imul', [0x0f, 0xaf, 0xc1]],
        ['lock cmpxchg', [0xf0, 0x0f, 0xb1, 0x0f]], ['lock cmpxchg8b', [0xf0, 0x0f, 0xc7, 0x0f]],
        ['lock xadd', [0xf0, 0x0f, 0xc1, 0x0f]], ['rdtsc', [0x0f, 0x31]],
        ['setz', [0x0f, 0x94, 0xc0]], ['stosd', [0xab]], ['lodsd', [0xad]], ['leave', [0xc9]]]))
    {
        assert.equal(unseen(bytes), false, name);
    }
    // At 32 bits 48 is an instruction of its own, dec eax, and not a prefix of the next.
    assert.equal(unseen([0x48, 0xa5]), false);
});
