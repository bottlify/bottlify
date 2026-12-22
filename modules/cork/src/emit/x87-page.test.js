/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An x87 instruction whose operand lies on a page that is not there faults with the x87 as it
 * was, whatever the stack: its page fault comes before the stack fault an empty register or a
 * full one raises, and the program's handler, or the host once it brought the page, has the
 * instruction run again.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PageFlag } from '../runtime/pages.js';
import { createTestMachine } from '../testing/machine.js';

const CODE = 0x1000, DATA = 0x8000;
const FNINIT = [0xdb, 0xe3], FINCSTP = [0xd9, 0xf7], FLDZ = [0xd9, 0xee], HLT = 0xf4;
/** By instruction, on [ebx]: those that read ST(0), and those that push. */
const READING = { 'fadd m32': [0xd8, 0x03], 'fmul m64': [0xdc, 0x0b], 'fiadd m32': [0xda, 0x03],
    'fidivr m16': [0xde, 0x3b], 'fcom m32': [0xd8, 0x13], 'ficomp m32': [0xda, 0x1b],
    'fst m32': [0xd9, 0x13], 'fstp m64': [0xdd, 0x1b], 'fstp m80': [0xdb, 0x3b],
    'fistp m32': [0xdb, 0x1b], 'fistp m64': [0xdf, 0x3b], 'fbstp m80': [0xdf, 0x33] };
const PUSHING = { 'fld m32': [0xd9, 0x03], 'fld m64': [0xdd, 0x03], 'fld m80': [0xdb, 0x2b],
    'fild m32': [0xdb, 0x03], 'fild m64': [0xdf, 0x2b] };

/** The x87's top, tags, status and control as the machine ends.
 * @param {number[]} code @param {boolean} closed */
const endOf = (code, closed)=>{
    const m = createTestMachine();
    m.write(CODE, [...code, HLT]);
    m.setReg('ebx', DATA);
    if (closed)
    {
        m.pages.markRange(DATA, 4096, PageFlag.INACCESSIBLE);
    }
    const { kind, vector, eip } = m.runProgram(CODE);
    const view = new DataView(m.memory.buffer);
    return { fault: kind === 4 ? { vector, eip } : null, x87: [view.getUint8(m.layout.x87Top),
        view.getUint8(m.layout.x87Empty), view.getUint16(m.layout.x87Status, true),
        view.getUint16(m.layout.x87Control, true)] };
};

for (const [stack, before, forms] of /** @type {[string, number[], Record<string, number[]>][]} */ ([
    ['empty', FNINIT, READING],
    // A full one, its top moved from where the block was made for it.
    ['full', [...FNINIT, ...Array(8).fill(FLDZ).flat(), ...FINCSTP], PUSHING]]))
{
    for (const [name, op] of Object.entries(forms))
    {
        test(`${name} on a page not there leaves the x87 as it was, its stack ${stack}`, ()=>{
            const { x87, fault } = endOf([...before, ...op], true);
            assert.deepEqual(fault, { vector: 13, eip: CODE + before.length });
            assert.deepEqual(x87, endOf(before, false).x87);
            // On a page that is there the stack fault is raised as ever.
            assert.equal(endOf([...before, ...op], false).x87[2] & 0x41, 0x41);
        });
    }
}
