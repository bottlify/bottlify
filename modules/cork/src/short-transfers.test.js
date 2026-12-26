/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Transfers with an operand-size prefix, as an Intel processor (a Xeon, asked 2026-12-26) made
 * them: in 32-bit code EIP is cut to 16 bits and the stack holds a word; long mode's ignore it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MODE_64, decode } from './decode/decoder.js';
import { interpret } from './interp.js';
import { createState } from './ir.js';
import { formRegion } from './region.js';

const AT = 0x10012340, STACK = 0x10030000;

/** What each left: EIP, ESP and the word or dword it pushed, with ECX 0x10015004 and
 * 0x10015678 on the stack. @type {[string, number[], number, number, number?][]} */
const MADE = [
    ['jmp short back', [0x66, 0xeb, 0xf0], 0x2333, STACK],
    ['jmp short on', [0x66, 0xeb, 0x10], 0x2353, STACK],
    ['jmp near on', [0x66, 0xe9, 0x10, 0], 0x2354, STACK],
    ['jmp near back', [0x66, 0xe9, 0xf0, 0xff], 0x2334, STACK],
    ['jno short', [0x66, 0x71, 0xf0], 0x2333, STACK],
    ['jo short, not taken', [0x66, 0x70, 0xf0], AT + 3, STACK],
    ['jno near', [0x66, 0x0f, 0x81, 0xf0, 0xff], 0x2335, STACK],
    ['jo near, not taken', [0x66, 0x0f, 0x80, 0xf0, 0xff], AT + 5, STACK],
    ['loop', [0x66, 0xe2, 0xf0], 0x2333, STACK],
    ['call', [0x66, 0xe8, 0x10, 0], 0x2354, STACK - 2, 0x2344],
    ['ret', [0x66, 0xc3], 0x5678, STACK + 2],
    ['ret 4', [0x66, 0xc2, 4, 0], 0x5678, STACK + 6],
    ['call cx', [0x66, 0xff, 0xd1], 0x5004, STACK - 2, 0x2343],
    ['jmp cx', [0x66, 0xff, 0xe1], 0x5004, STACK],
    ['call [esp]', [0x66, 0xff, 0x14, 0x24], 0x5678, STACK - 2, 0x2344],
];

for (const [what, code, eip, esp, pushed] of MADE)
{
    test(`${what} with an operand-size prefix goes where the processor went`, ()=>{
        /** @type {Map<number, number>} */
        const bytes = new Map(code.map((byte, i)=>[AT + i, byte]));
        [0x78, 0x56, 1, 0x10].forEach((byte, i)=>bytes.set(STACK + i, byte));
        const state = createState({
            read: (address, size)=>Array.from({ length: size }, (_, i)=>
                (bytes.get(address + i) ?? 0) * 2 ** (8 * i)).reduce((sum, one)=>sum + one, 0),
            write: (address, size, value)=>{
                for (let i = 0; i < size; i++)
                {
                    bytes.set(address + i, value >>> 8 * i & 0xff);
                }
            } }, { eip: AT, esp: STACK });
        state.reg[1] = 0x10015004;
        assert.equal(interpret(state, 1), 1);
        assert.deepEqual([state.eip, state.reg[4] >>> 0], [eip, esp]);
        pushed !== undefined && assert.deepEqual([0, 1, 2].map(i=>bytes.get(esp + i)),
            [pushed & 0xff, pushed >>> 8, 0x78], 'a word on the stack, no more');
        // The emitter has the jumps; what puts a word on the stack is the interpreters'.
        const region = formRegion(address=>bytes.get(address) ?? 0xf4, AT);
        const word = /^(call|ret)/.test(what);
        assert.equal(region.blocks[0].exit.kind === 'cut', word);
    });
}

test('long mode ignores the prefix on a transfer', ()=>{
    for (const [code, target] of /** @type {[number[], number][]} */ ([
        [[0x66, 0xeb, 0xf0], AT + 3 - 0x10], [[0x66, 0xe9, 0x10, 0, 0, 0], AT + 6 + 0x10],
        [[0x66, 0x71, 0xf0], AT + 3 - 0x10], [[0x66, 0xe2, 0xf0], AT + 3 - 0x10]]))
    {
        const made = /** @type {any} */ (decode(at=>code[at - AT] ?? 0, AT, MODE_64));
        assert.deepEqual([made.length, made.operands[0].target], [code.length, target]);
    }
});
