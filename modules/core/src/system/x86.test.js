/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assemble, layOut, linkedAt } from './x86.js';

/** @param {number} count */
const nops = count=>new Array(count).fill(0x90);

test('a branch is two bytes where a byte reaches its label, forwards and back', ()=>{
    assert.deepEqual([...assemble([{ label: 'top' }, [0x90], { jcc: 0x75, to: 'end' },
        { jcc: 0xeb, to: 'top' }, { label: 'end' }, [0xc3]])],
    [0x90, 0x75, 0x02, 0xeb, 0xfb, 0xc3]);
});

test('one its label is past, or that says near, is a rel32, and moves what follows', ()=>{
    // The far jz grows by four, which puts the label past the jump's byte as well.
    const code = assemble([{ jcc: 0x74, to: 'end' }, { jcc: 0xeb, to: 'end' }, nops(127),
        { label: 'end' }, { jcc: 0xeb, to: 'end', near: true }]);
    assert.deepEqual([...code.subarray(0, 8)], [0x0f, 0x84, 129, 0, 0, 0, 0xeb, 127]);
    assert.deepEqual([...code.subarray(-5)], [0xe9, 0xfb, 0xff, 0xff, 0xff]);
    const far = assemble([{ jcc: 0xeb, to: 'end' }, nops(128), { label: 'end' }]);
    assert.deepEqual([...far.subarray(0, 5)], [0xe9, 128, 0, 0, 0]);
    assert.equal(far.length, 133);
});

test('a branch with no rel32 form past a byte, and one to no label, are errors', ()=>{
    assert.throws(()=>assemble([{ jcc: 0xe3, to: 'end' }, nops(128), { label: 'end' }]),
        /branch to end does not fit a byte/);
    assert.throws(()=>assemble([{ jcc: 0x74, to: 'nowhere' }]), /no label nowhere/);
});

test('a call and a jump outside lie zero until the routine is placed', ()=>{
    const routine = layOut([[0x90], { call: 'trap' }, { jmp: 'other' }]);
    assert.deepEqual(routine.jumps, [{ at: 2, trap: 'trap' }, { at: 7, trap: 'other' }]);
    assert.deepEqual([...routine.code], [0x90, 0xe8, 0, 0, 0, 0, 0xe9, 0, 0, 0, 0]);
    assert.deepEqual([...linkedAt(routine, 0x1000, { trap: 0x1006, other: 0x100b })],
        [0x90, 0xe8, 0, 0, 0, 0, 0xe9, 0, 0, 0, 0]);
    assert.deepEqual([...linkedAt(routine, 0x1000, { trap: 0x1106, other: 0xf0b })],
        [0x90, 0xe8, 0, 1, 0, 0, 0xe9, 0, 0xff, 0xff, 0xff]);
});
