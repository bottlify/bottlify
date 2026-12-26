/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A repeated string instruction is charged to the turn by what it did and can be left midway,
 * as an interrupt leaves one. Whatever budget it is run by, a program sees what one run of it
 * leaves: the registers, the flags, the memory and one instruction retired.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CORPUS, compare } from '../testing/long-machine.js';
import { createTestMachine } from '../testing/machine.js';
import { Exit } from './module.js';
import { CallStack } from '../runtime/state-places.js';

const CODE = 0x1000;
const FROM = 0x10000;
const TO = 0x50000;
const BYTES = 0x20000;
const REGISTERS = ['eax', 'ecx', 'esi', 'edi', 'esp'];

/**
 * The instruction run to its end by turns of `budget`.
 * @param {number[]} instruction
 * @param {{ size: number, down?: boolean, lead?: number, differ?: number, budget: number }} how
 *     `lead`: the destination so far past the source, not apart from it; `differ`: the byte
 *     at which two equal stretches part
 */
function byTurns(instruction, { size, down = false, lead, differ, budget }){
    const m = createTestMachine();
    const from = Uint8Array.from({ length: BYTES }, (_, k)=>(k * 7 + (k >>> 8)) & 0xff);
    m.write(FROM, [...from]);
    const to = lead === undefined ? TO : FROM + lead;
    if (differ !== undefined)
    {
        m.write(TO, [...from]);
        m.write(TO + differ, [from[differ] ^ 1]);
    }
    m.write(CODE, [down ? 0xfd : 0xfc, ...instruction, 0xf4]);
    m.setReg('esp', 0x80000);
    m.setReg('eax', 0x11223344);
    m.setReg('esi', FROM + (down ? BYTES - size : 0));
    m.setReg('edi', to + (down ? BYTES - size : 0));
    m.setReg('ecx', BYTES / size - (lead ?? 0));
    let retired = 0;
    let turns = 0;
    let eip = CODE;
    for (;;)
    {
        const exit = m.runProgram(eip, { budget });
        retired += exit.retired;
        turns++;
        eip = exit.eip;
        if (exit.kind === Exit.HALT)
        {
            break;
        }
        assert.equal(exit.kind, Exit.BUDGET);
        assert.ok(turns < 10_000, 'it goes on');
    }
    return { turns, left: { retired, flags: m.eflags(),
        registers: REGISTERS.map(name=>m.reg(name)), memory: [...m.read(TO, BYTES)],
        source: [...m.read(FROM, BYTES)] } };
}

const REP = 0xf3;
const REPNE = 0xf2;
/** @type {[string, number[], Parameters<typeof byTurns>[1] extends infer H ? Omit<H, 'budget'> : never][]} */
const CASES = [
    ['rep movsd', [REP, 0xa5], { size: 4 }],
    ['rep movsw', [REP, 0x66, 0xa5], { size: 2 }],
    ['rep movsb', [REP, 0xa4], { size: 1 }],
    ['rep movsd going down', [REP, 0xa5], { size: 4, down: true }],
    ['rep movsb over what it has just written', [REP, 0xa4], { size: 1, lead: 1 }],
    ['rep stosd of unlike bytes', [REP, 0xab], { size: 4 }],
    ['rep stosb', [REP, 0xaa], { size: 1 }],
    ['rep lodsd', [REP, 0xad], { size: 4 }],
    ['repe cmpsb to a difference', [REP, 0xa6], { size: 1, differ: 100_001 }],
    ['repne scasb to the end', [REPNE, 0xae], { size: 1 }],
];

for (const [name, instruction, how] of CASES)
{
    test(`${name} by turns leaves what one run of it leaves`, ()=>{
        const whole = byTurns(instruction, { ...how, budget: 1 << 30 });
        assert.equal(whole.turns, 1);
        for (const budget of [1, 700, 5000])
        {
            const some = byTurns(instruction, { ...how, budget });
            assert.deepEqual(some.left, whole.left, `turns of ${budget}`);
            assert.ok(some.turns > 1, `${some.turns} turns of ${budget}`);
        }
    });
}

test('what a copy is charged is told apart from what retired', ()=>{
    const m = createTestMachine();
    m.write(CODE, [REP, 0xa5, 0xf4]);
    m.setReg('esp', 0x80000);
    m.setReg('esi', FROM);
    m.setReg('edi', TO);
    m.setReg('ecx', BYTES / 4);
    const exit = m.runProgram(CODE, { budget: 1 << 30 });
    assert.equal(exit.retired, 2);
    const work = new DataView(m.memory.buffer).getInt32(m.layout.regs + CallStack.WORK, true);
    assert.equal(work, (BYTES - 4096) / 16, 'every page it went on past');
});

test('at 64 bits a repeated string instruction by turns leaves what the interpreter leaves', ()=>{
    const half = CORPUS.dataSize / 2;
    /** @type {typeof CASES} */
    const quads = [['rep movsq', [REP, 0x48, 0xa5], { size: 8 }],
        ['rep movsq going down', [REP, 0x48, 0xa5], { size: 8, down: true }],
        ['rep stosq of unlike bytes', [REP, 0x48, 0xab], { size: 8 }]];
    const cases = [...CASES, ...quads].map(([name, instruction, { size, down, lead }])=>{
        const back = down ? half - size : 0;
        const regs = [0x1122334455667788n, half / size - (lead ?? 0), 0, 0, 0x1000,
            0, CORPUS.dataAt + back, CORPUS.dataAt + (lead ?? half) + back, 0, 0, 0, 0, 0, 0, 0, 0]
            .map(value=>value.toString(16));
        return { ...CORPUS.cases[0], text: name, regs, flags: 0, seed: 1,
            code: Buffer.from([down ? 0xfd : 0xfc, ...instruction]).toString('hex') };
    });
    for (const budget of [1, 200, 1 << 30])
    {
        const { failures, exits } = compare(cases, { budget });
        assert.deepEqual(failures, [], `turns of ${budget}`);
        assert.equal(exits, cases.length);
    }
});
