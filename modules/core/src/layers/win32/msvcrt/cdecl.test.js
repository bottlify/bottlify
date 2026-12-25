/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { argumentPlan, readLongArguments } from '../../bridge/internal/arguments.js';
import { halvesOf } from '../../bridge/internal/long-machine.fixture.js';
import { variadic } from './cdecl.js';
import { shapeOf } from '../../../system/signature.js';

test('a 64-bit caller\'s variadic address is whole, whatever its low half\'s sign', ()=>{
    const passed = [0x190001000, 0x90001000, 0x140001000, 0xffffffff];
    /** @type {number[]} */
    const seen = [];
    const entry = variadic('int f(const char *format, ...)', (_fixed, rest)=>{
        seen.push(...passed.map((_, index)=>rest.pointer(index)));
        return 0;
    });
    /** @type {number[] & { high?: number[] }} */
    const args = [];
    /** @type {number[]} */
    const high = [];
    // RCX is the format; RDX, which the bridge keeps in R11, R8 and R9, then the stack.
    const registers = /** @type {Record<string, number>} */ ({ rcx: 0, r11: passed[0],
        r8: passed[1], r9: passed[2] });
    readLongArguments(argumentPlan(entry.argBytes / 4, shapeOf(entry)), {
        readRegHalf: halvesOf(name=>BigInt(registers[name])),
        readXmm: ()=>[0, 0, 0, 0],
    }, { readU32: address=>(address === 0x28 ? passed[3] : 0) }, 0, args, high);
    args.high = high;
    entry.handler(args);
    assert.deepEqual(seen, passed);
    seen.length = 0;
    entry.handler([0, ...passed]);
    assert.deepEqual(seen, passed, 'and as a caller of ours gives them, joined already');
});
