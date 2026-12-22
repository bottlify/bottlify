/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of a loop past `LOOP_BLOCKS`, which is no wasm loop: its jumps back take the
 * region's dispatch and its blocks need no copies. Seeded loops of a few blocks and of many,
 * small loops inside them, entered at every block and left at every budget, leave what the
 * interpreter leaves, at both widths.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestMachine } from '../testing/machine.js';
import { CORPUS, compare } from '../testing/long-machine.js';
import { random } from '../testing/seeded-pieces.js';
import { blockState, interpret } from '../interp.js';
import { Exit } from './region.js';

const CODE = 0x1000;
const REGISTERS = ['eax', 'ecx', 'edx', 'ebx', 'esi', 'edi', 'eip', 'eflags'];

/** @param {number} value */
const le = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];

/**
 * `turns` of a loop of `cases` cases, each run or passed over by a bit of a number the turn
 * makes, every third with a loop of its own in it. The same bytes at both widths.
 *
 * @param {number} seed @param {number} cases @param {number} turns
 */
function program(seed, cases, turns){
    const next = random(seed);
    const any = ()=>Math.floor(next() * 2 ** 32);
    const code = [0xb9, ...le(turns), 0xb8, ...le(any())];      // mov ecx, turns; mov eax, any
    const top = code.length;
    code.push(0x69, 0xc0, ...le(0x343fd), 0x05, ...le(any()));  // imul eax, eax, ..; add eax, ..
    for (let k = 0; k < cases; k++)
    {
        const body = [
            [0x81, 0xc3, ...le(any())],                         // add ebx, any
            [0x81, 0xf2, ...le(any())],                         // xor edx, any
            [0x01, 0xda, 0x11, 0xc3],                           // add edx, ebx; adc ebx, eax
        ][Math.floor(next() * 3)];
        if (k % 3 === 0)
        {
            // mov esi, 1 to 4; L: add edi, esi; sub esi, 1; jnz L
            body.push(0xbe, ...le(1 + Math.floor(next() * 4)), 0x01, 0xf7, 0x83, 0xee, 0x01,
                0x75, 0xf9);
        }
        code.push(0xa9, ...le(1 << Math.floor(next() * 31)), 0x74, body.length, ...body);
    }
    code.push(0x83, 0xe9, 0x01);                                // sub ecx, 1
    code.push(0x0f, 0x85, ...le(top - (code.length + 6)));      // jnz top
    return [...code, 0xf4];
}

/**
 * The state after `count` instructions of `code` from the registers `from`, interpreted.
 *
 * @param {number[]} code @param {Record<string, number>} from @param {number} count
 */
function interpreted(code, from, count){
    const m = createTestMachine();
    m.write(CODE, code);
    set(m, from);
    const state = blockState({ memory: m.memory, layout: m.layout });
    state.syncIn();
    interpret(state, count);
    state.syncOut();
    return m;
}

/** @param {ReturnType<typeof createTestMachine>} m @param {Record<string, number>} from */
function set(m, from){
    for (const [name, value] of Object.entries(from))
    {
        name === 'eip' ? new DataView(m.memory.buffer).setUint32(m.layout.eip, value, true)
            : name === 'eflags' ? m.setEflags(value) : m.setReg(name, value);
    }
}

/**
 * What a program sees of `m`; the flags only at its end, the last turn's `sub` having made
 * them: before it, those the code ahead writes over unread are the translator's to drop.
 *
 * @param {ReturnType<typeof createTestMachine>} m @param {boolean} ended
 */
const seen = (m, ended)=>REGISTERS.map(name=>(name === 'eip' ? m.eip()
    : name === 'eflags' ? ended && m.eflags() : m.reg(name)));

for (const [name, cases, large] of /** @type {[string, number, boolean][]} */ (
    [['a small loop', 4, false], ['a large loop', 20, true]]))
{
    test(`${name} entered at any block and left at any budget leaves what the interpreter`
        + ' leaves', ()=>{
        for (let seed = 1; seed <= 6; seed++)
        {
            const code = program(seed, cases, 5);
            const m = createTestMachine();
            m.write(CODE, code);
            const { translation, region } = m.translate(CODE);
            assert.ok(region.blocks.length > (large ? 40 : 8), `${region.blocks.length} blocks`);
            assert.equal(translation.copiesIndex === -1, large, 'copies');
            const next = random(seed * 77);
            for (const block of region.blocks)
            {
                const from = Object.fromEntries(REGISTERS.map(each=>[each,
                    Math.floor(next() * 2 ** 32)]));
                Object.assign(from, { eip: block.start, ecx: 1 + Math.floor(next() * 3),
                    esi: 1 + Math.floor(next() * 3), eflags: 0x202 });
                const one = createTestMachine();
                one.write(CODE, code);
                set(one, from);
                const unit = one.translate(CODE);
                const budget = 1 + Math.floor(next() * 90);
                for (let runs = 0; runs < 400; runs++)
                {
                    const exit = unit.run(one.eip(), budget);
                    const which = `seed ${seed}, block ${block.start.toString(16)}, budget ${
                        budget}, exit ${exit.kind} after ${one.counter()}`;
                    const ended = exit.kind === Exit.HALT;
                    assert.deepEqual(seen(one, ended),
                        seen(interpreted(code, from, one.counter()), ended), which);
                    if (ended)
                    {
                        break;
                    }
                    // A block's copy goes to the loop's head by the entry hash, not here.
                    assert.ok(exit.kind === Exit.BUDGET
                        || !large && exit.kind === Exit.UNTRANSLATED, which);
                    assert.ok(runs < 399, `${which}: never ended`);
                }
            }
        }
    });

    test(`long mode's ${name.slice(2)} leaves what the interpreter leaves`, ()=>{
        const ones = Array.from({ length: 8 }, (_, seed)=>({ ...CORPUS.cases[0],
            text: `${name}, seed ${seed}`,
            code: Buffer.from(program(100 + seed, cases, 40)).toString('hex') }));
        for (const budget of [7, 100, 10000])
        {
            const { failures, stats } = compare(ones, { budget });
            assert.deepEqual(failures, [], `budget ${budget}`);
            assert.ok(stats.translated > 0, JSON.stringify(stats));
        }
    });
}
