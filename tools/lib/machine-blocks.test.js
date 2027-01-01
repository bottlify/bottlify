/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blockCode } from './machine-blocks.mjs';

/** A listing of x86-64 lines, four bytes each: a mark by its number, a jump by its line.
 * @param {(string | number)[]} code */
const listing = code=>code.map((one, at)=>{
    const text = typeof one === 'number'
        ? `movl [r8+0x13fc],0x6b5a${one.toString(16).padStart(4, '0')}`
        : one.replace(/^(j\w+) (\d+)$/, (_, op, to)=>
            `${op} 0x${(4096 + 4 * to).toString(16)}  <+0x${(4 * to).toString(16)}>`);
    return `0x${(4096 + 4 * at).toString(16)} ${(4 * at).toString(16)}  90909090 ${text}`;
});
/** What is left of each line: its instruction. @param {Map<number, string[]>} code */
const told = code=>Object.fromEntries([...code].map(([block, lines])=>
    [block, lines.map(line=>line.split(/\s+/)[3])]));

test('a block is what a run of it executes, not the cold code laid behind it', ()=>{
    const { code } = blockCode(listing([
        0, 'addl', 'jnz 8', 'subl', 'jmp 12', // block 0: a guard's far side is at 8
        'int3l', 'int3l', 'int3l',
        'shll', 'call', 'movl', 'ret', // the guard's far side: it leaves
        1, 'cmpl', 'jl 0', 'xorl', 'ret', // block 1: back to block 0, or out
    ]), 0x13fc);
    assert.deepEqual(told(code), { 0: ['addl', 'jnz', 'subl', 'jmp'], 1: ['cmpl', 'jl'] });
});

test('a block with no way to another is its way out', ()=>{
    const { code } = blockCode(listing([0, 'addl', 'jz 5', 'movl', 'ret', 'int3l']), 0x13fc);
    assert.deepEqual(told(code), { 0: ['addl', 'jz', 'movl', 'ret'] });
});
