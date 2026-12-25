/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The vector and the MMX registers on a way out written before the code that writes them: a `ret`
 * inside a loop, its callee formed in, that leaves for an address outside, and a write to the
 * host's port in one. Each beside the interpreter: what the code after it reads is what the loop
 * wrote last.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMachine } from '../machine.js';

const CODE = 0x401000, CALLEE = 0x401100, OUTSIDE = 0x403000, DATA = 0x500000;
const TURNS = 400, INNER = 5, PORT = 0xb077;

/** @param {number} value */
const le = value=>[value & 0xff, value >> 8 & 0xff, value >> 16 & 0xff, value >>> 24];
/** A jump's or a call's bytes. @param {number[]} code @param {number} from  where `code` lies
 * @param {number[]} opcode @param {number} to */
const leap = (code, from, opcode, to)=>
    code.push(...opcode, ...le(to - (from + code.length + opcode.length + 4)));

/** What each class of register is written, added up and stored with.
 * @type {Record<string, Record<'clear' | 'write' | 'add' | 'store', number[]>>} */
const CLASSES = {
    // pxor xmm0, xmm0; movd xmm0, edi; paddd xmm7, xmm0; movd [DATA], xmm7
    xmm: { clear: [0x66, 0x0f, 0xef, 0xc0], write: [0x66, 0x0f, 0x6e, 0xc7],
        add: [0x66, 0x0f, 0xfe, 0xf8], store: [0x66, 0x0f, 0x7e, 0x3d, ...le(DATA)] },
    mm: { clear: [0x0f, 0xef, 0xc0], write: [0x0f, 0x6e, 0xc7],
        add: [0x0f, 0xfe, 0xf8], store: [0x0f, 0x7e, 0x3d, ...le(DATA)] },
    // The same with x87 code in the region, on a way no turn takes: test edi, edi; jnz +4.
    mixed: { clear: [0x0f, 0xef, 0xc0], write: [0x85, 0xff, 0x75, 0x04, 0xd9, 0xe8, 0xdd, 0xd8,
        0x0f, 0x6e, 0xc7], add: [0x0f, 0xfe, 0xf8], store: [0x0f, 0x7e, 0x3d, ...le(DATA)] },
};

/** Every turn a loop that calls and writes the register, then a jump to its callee with an
 * address outside to return to, where the register is added up.
 * @param {typeof CLASSES['xmm']} of */
function program({ clear, write, add, store }){
    const code = [0xbf, ...le(TURNS)]; // mov edi, TURNS
    const outer = CODE + code.length;
    code.push(...clear, 0xbb, ...le(INNER)); // mov ebx, INNER
    const inner = CODE + code.length;
    leap(code, CODE, [0xe8], CALLEE);
    code.push(...write, 0x4b); // dec ebx
    leap(code, CODE, [0x0f, 0x85], inner);
    code.push(0x68, ...le(OUTSIDE)); // push OUTSIDE
    leap(code, CODE, [0xe9], CALLEE);
    const outside = [...add, 0x4f]; // dec edi
    leap(outside, OUTSIDE, [0x0f, 0x85], outer);
    outside.push(...store, 0xf4);
    return [{ at: CODE, code }, { at: CALLEE, code: [0x40, 0xc3] }, { at: OUTSIDE, code: outside }];
}

/** Every turn a write to the port, the register added up, then written.
 * @param {typeof CLASSES['xmm']} of */
function portProgram({ clear, write, add, store }){
    // mov edi, TURNS; mov edx, PORT
    const code = [0xbf, ...le(TURNS), 0xba, ...le(PORT), ...clear];
    const again = CODE + code.length;
    code.push(0xef, ...add, ...write, 0x4f); // out dx, eax; dec edi
    leap(code, CODE, [0x0f, 0x85], again);
    code.push(...store, 0xf4);
    return [{ at: CODE, code }];
}

/** @param {ReturnType<typeof program>} pieces @param {Record<string, unknown>} config */
async function sumOf(pieces, config){
    const m = createMachine({ ramSize: 16 << 20, trapPort: PORT,
        config: { hotThreshold: 2, ...config } });
    try
    {
        pieces.forEach(({ at, code })=>m.load(at, code));
        m.setReg('esp', 0xf00000);
        m.setReg('eip', CODE);
        let [reason, retired, translated] = ['trap', 0, 0];
        while (reason === 'trap')
        {
            const stop = await m.run({ maxInstructions: 1_000_000 });
            reason = stop.reason;
            retired += stop.retired;
            translated += stop.translated;
        }
        return { reason, retired, translated,
            sum: Buffer.from(m.read(DATA, 4)).readUInt32LE(0) };
    }
    finally
    {
        m.dispose();
    }
}

for (const [name, of] of Object.entries(CLASSES))
{
    const all = TURNS * (TURNS + 1) / 2;
    /** @type {[string, ReturnType<typeof program>, number][]} */ ([
        ['a ret that leaves a loop', program(of), all],
        // The last turn's is never read.
        ['a write to the port in one', portProgram(of), all - 1],
    ]).forEach(([way, pieces, sum])=>test(`${name}: ${way} has what it wrote after`, async()=>{
        const wanted = await sumOf(pieces, { translate: false });
        assert.equal(wanted.sum, sum);
        for (const config of [{}, { formDepth: 0 }, { leafCalls: false }, { callReturn: false }])
        {
            const { translated, ...got } = await sumOf(pieces, config);
            assert.deepEqual(got, { reason: wanted.reason, retired: wanted.retired,
                sum: wanted.sum }, JSON.stringify(config));
            assert.ok(translated > wanted.retired / 2, `${translated} translated`);
        }
    }));
}
