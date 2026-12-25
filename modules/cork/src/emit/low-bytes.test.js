/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formRegion } from '../region.js';
import { BlockEdges } from './edges.js';
import { owedInto } from './low-bytes.js';
import { closeTables, openTables } from './workspace.js';

const [AL, CL] = [1, 2];

/** The bytes owed as each block starts, by its place in the code. @param {number[]} code */
function owedAt(code){
    openTables();
    try
    {
        const { blocks } = formRegion(at=>code[at - 0x1000] ?? 0xf4, 0x1000, {});
        const owed = owedInto(blocks, new BlockEdges().over(blocks, new Map(), false));
        return owed && Object.fromEntries(blocks.map(({ start }, i)=>[start - 0x1000, owed[i]]));
    }
    finally
    {
        closeTables();
    }
}

test('a loop that moves bytes starts its turns with them owed, and a block that reads the'
    + ' register whole pays', ()=>{
    // 0: inc esi; 1: mov cl, [esi]; cmp cl, 5Eh; jne 12; 8: mov al, [esi+1]; nop;
    // 12: movzx eax, cl; add edx, eax; 17: mov al, [esi+1]; inc esi; test al, al; jne 1; ret
    const scan = [0x46, 0x8a, 0x0e, 0x80, 0xf9, 0x5e, 0x75, 0x04, 0x8a, 0x46, 0x01, 0x90,
        0x0f, 0xb6, 0xc1, 0x01, 0xc2, 0x8a, 0x46, 0x01, 0x46, 0x84, 0xc0, 0x75, 0xe8, 0xc3];
    assert.deepEqual(owedAt(scan), { 0: 0, 1: AL | CL, 8: AL | CL, 12: AL | CL, 25: AL | CL });

    // The same with ecx read whole at the turn's end (add edx, ecx for test al, al): paid there.
    const whole = [...scan.slice(0, 21), 0x01, 0xca, ...scan.slice(23)];
    assert.equal(owedAt(whole)?.[1], AL);

    assert.equal(owedAt([0x8b, 0x06, 0x46, 0x75, 0xfb, 0xc3]), null, 'no byte is written');
});
