/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ENTRY, LATE, ZEROED, nothingYet, readerInto, tell, weightsOf } from './jsc-code.mjs';

/** Two functions as the engine tells them, cut to a few lines. */
const SAID = `Generated BBQ functionIndexSpace:(8),name:(.wasm-function[r1]),wasmSize:(40)
   Code at [0x1000, 0x1040):
          0x1000: push %rbp
          0x1004: movl $0x0, -0x10c(%rbp); initialize locals
          0x100e: movl $0x0, -0x108(%rbp)
    [     0xd] GetLocal
          0x1018: movl -0x20(%rbp), %eax
    [    0x1d] I32Const
    [    0x1f] I32And
          0x101b: and $0x1, %eax
    [    0x20] GetLocal
          0x101e: movl -0x120(%rbp), %eax
    [    0x24] End
          0x1024: ret
    (End Of Main Code)
          0x1025: mov %rbp, %r10
          0x1028: jmp 0x1018
Generated BBQ functionIndexSpace:(9),sig:((I32) -> [I32]),name:(.wasm-function[r2]),wasmSize:(10)
   Code at [0x2000, 0x2010):
          0x2000: push %rbp
    [     0xd] GetLocal
          0x2004: movl -0x20(%rbp), %eax
    (End Of Main Code)`;

function read(){
    const sum = nothingYet();
    const line = readerInto(sum);
    [...SAID.split('\n'), 'Generated BBQ wasmSize:(0'].forEach(line);
    return sum;
}

test('each machine instruction goes to the wasm one it stands under, to the last byte', ()=>{
    const { code, wasm, by } = read();
    assert.deepEqual([code, wasm], [0x50, 50]);
    assert.deepEqual(Object.fromEntries([...by].map(([name, { bytes, count }])=>
        [name, [bytes, count]])), { [ENTRY]: [8, 0], [ZEROED]: [20, 0], GetLocal: [21, 3],
        I32Const: [0, 1], I32And: [3, 1], End: [1, 1], [LATE]: [27, 0] });
});

test('what an instruction weighs is by its opcode, and the table says how many there are', ()=>{
    const sum = read();
    assert.deepEqual(weightsOf(sum), { 0x0b: 1, 0x20: 7, 0x71: 3 });
    assert.match(tell(sum, 3), /GetLocal +0\.00 +26\.3 % +3 of 7\.0 bytes/);
});
