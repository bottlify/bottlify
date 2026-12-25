/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLeftInstructions } from './left-instructions.js';

/** What `codes` are counted as. @param {number[][]} codes @param {boolean} long */
function counted(codes, long){
    const bytes = codes.flatMap(code=>[...code, ...Array(16 - code.length).fill(0)]);
    const left = createLeftInstructions(at=>bytes[at] ?? 0, long);
    codes.forEach((_, i)=>left.note(i * 16));
    return left.report();
}

test('an instruction left is named by its prefixes, opcode and group, the most met first', ()=>{
    assert.deepEqual(counted([[0xf0, 0x48, 0x0f, 0xc7, 0x0b], [0xf0, 0x48, 0x0f, 0xc7, 0x0b],
        [0x66, 0x66, 0x2e, 0x0f, 0x1f, 0x84], [0x66, 0x0f, 0x3a, 0x0b, 0xc1], [0xff, 0x0b]], true),
    ['lock rex.w 0f c7 /1: 2', '66 0f 1f: 1', '66 0f 3a 0b: 1', 'ff /1: 1']);
    // At 32 bits 48 is an instruction of its own.
    assert.deepEqual(counted([[0x48, 0x0f]], false), ['48: 1']);
});
