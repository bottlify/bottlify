/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A test machine that runs a program again takes the translation it made, and makes another
 * wherever the code or what it is compiled for is not the same: a suite that judged old code
 * would pass on anything.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fingerprint } from '../fingerprint.js';
import { createTestMachine } from './machine.js';

const AT = 0x1000;

/** A machine, and how many regions it has translated. */
function counted(){
    const m = createTestMachine();
    const { translate } = m;
    let made = 0;
    m.translate = function(...given){
        made++;
        return translate.apply(this, given);
    };
    return { m, made: ()=>made };
}

test('a program run again over other data is translated once', ()=>{
    const { m, made } = counted();
    // mov eax, [0x2000]; call +1; hlt; add eax, eax; ret
    m.write(AT, [0xa1, 0, 0x20, 0, 0, 0xe8, 1, 0, 0, 0, 0xf4, 0x01, 0xc0, 0xc3]);
    /** @type {{ regions: number, runs: number, retired: number }[]} */
    const said = [];
    let first = 0;
    for (const value of [21, 4, 0x70000000])
    {
        m.writeU32(0x2000, value);
        m.setReg('esp', 0x8000);
        const { kind, regions, runs, retired } = m.runProgram(AT);
        assert.equal(kind, 3);
        assert.equal(m.reg('eax'), value * 2 >>> 0);
        said.push({ regions, runs, retired });
        first ||= made();
    }
    assert.equal(made(), first, 'nothing translated after the first run');
    assert.deepEqual(said, [said[0], said[0], said[0]], 'each run counts as the first did');
});

test('code written over between two runs is translated again, and back again', ()=>{
    const { m } = counted();
    for (const value of [1, 2, 1, 3])
    {
        m.write(AT, [0xb8, value, 0, 0, 0, 0xf4]); // mov eax, value; hlt
        assert.equal(m.runProgram(AT).kind, 3);
        assert.equal(m.reg('eax'), value);
    }
});

test('each precision control has its own translation, whichever ran before', ()=>{
    const { m, made } = counted();
    // fld qword [0x2000]; fadd qword [0x2008]; fstp qword [0x2010]; hlt
    m.write(AT, [0xdd, 0x05, 0, 0x20, 0, 0, 0xdc, 0x05, 8, 0x20, 0, 0,
        0xdd, 0x1d, 0x10, 0x20, 0, 0, 0xf4]);
    const view = new DataView(m.memory.buffer);
    const at = m.layout.ramBase + 0x2000;
    view.setFloat64(at, 1, true);
    view.setFloat64(at + 8, 2 ** -30, true);
    const sums = [0x27f, 0x07f, 0x27f, 0x07f].map(control=>{
        view.setUint16(m.layout.x87Control, control, true);
        assert.equal(m.runProgram(AT).kind, 3);
        return view.getFloat64(at + 16, true);
    });
    // Double keeps the small addend; single rounds it away.
    assert.deepEqual(sums, [1 + 2 ** -30, 1, 1 + 2 ** -30, 1]);
    assert.ok(made() >= 2, 'one translation would not do both');
});

test('two sets of helpers of one length are two translations', ()=>{
    const { m } = counted();
    const ROUTINE = 0x1100;
    const code = [0xb8, 9, 0, 0, 0, 0xc3]; // mov eax, 9; ret
    m.write(ROUTINE, code);
    m.write(AT, [0xe8, 0xfb, 0, 0, 0, 0xf4]); // call ROUTINE; hlt
    const read = (/** @type {number} */ address)=>m.read(address, 1)[0];
    /** The routine, a call to it formed as `mov eax, value`. @param {number} value */
    const formedAs = value=>[{ name: 'routine', length: code.length,
        hash: fingerprint(read, ROUTINE, code.length), body: [0xb8, value, 0, 0, 0] }];
    const [one, two] = [formedAs(1), formedAs(2)];
    const answers = [one, two, false, one].map(helpers=>{
        m.setReg('esp', 0x8000);
        assert.equal(m.runProgram(AT, { helpers }).kind, 3);
        return m.reg('eax');
    });
    assert.deepEqual(answers, [1, 2, 9, 1]);
});
