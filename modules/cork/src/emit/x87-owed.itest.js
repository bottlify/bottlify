/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Arithmetic on singles in floats, a product or a sum left untested where a sum takes it next
 * (`Owes` in x87.js), against the interpreter: seeded chains over numbers at every edge of a
 * float, and the numbers each bound is there for. What is stored is the same to the bit, as a
 * float and as a double, whether the region ran to its end or left anywhere in the chain; of two
 * NaNs either may be handed on, as of the arithmetic on doubles.
 */

import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { blockState, interpret } from '../interp.js';
import { createTestMachine } from '../testing/machine.js';
import { random } from '../testing/seeded-pieces.js';
import { INPUTS, OUTPUTS, chainOf, numbersOf } from '../testing/single-chains.js';
import { placeTestWorkspace } from '../testing/workspace.fixture.js';

const CODE = 0x1000, DATA = 0x4000;
/** Single precision, to nearest, every exception masked. */
const CONTROL = 0x07f;
const HALT = 3;
const CHAINS = 900, RUNS = 30;

before(placeTestWorkspace);

/** A machine, and what runs a program over numbers in it both ways. */
function runner(){
    const m = createTestMachine({ precise: false });
    const { layout } = m;
    const view = ()=>new DataView(m.memory.buffer);
    const interpreted = ()=>{
        const state = blockState({ memory: m.memory, layout });
        state.syncIn();
        interpret(state, 1000);
        state.syncOut();
        assert.ok(state.halted);
    };
    /** @param {Uint32Array} numbers */
    const begin = numbers=>{
        m.write(DATA, new Uint8Array(numbers.buffer));
        m.write(DATA + OUTPUTS, new Uint8Array(0x200));
        m.setReg('ebp', DATA);
        m.setReg('esp', 0x80000);
        view().setUint32(layout.eip, CODE, true);
        view().setUint16(layout.x87Control, CONTROL, true);
        view().setUint32(layout.x87Status, 0, true);
        view().setUint8(layout.x87Top, 0);
        view().setUint8(layout.x87Empty, 0xff);
    };
    return {
        /** @param {number[]} code */
        program(code){
            m.write(CODE, [...code, 0xf4]);
            return m.translate(CODE, { narrow: true, floats: true, speculate: true });
        },
        /**
         * What is stored by each, and whether the region ran to the program's end.
         * @param {ReturnType<typeof m.translate>} unit @param {Uint32Array} numbers
         * @param {number} stored
         */
        run(unit, numbers, stored){
            begin(numbers);
            interpreted();
            const wanted = m.read(DATA + OUTPUTS, 8 * stored).slice();
            begin(numbers);
            const whole = unit.run(CODE).kind === HALT;
            whole || interpreted();
            return { wanted, got: m.read(DATA + OUTPUTS, 8 * stored).slice(), whole };
        },
    };
}

/** The first number that differs, or -1. @param {Uint8Array} wanted @param {Uint8Array} got */
function differs(wanted, got){
    const [a, b] = [wanted, got].map(bytes=>new DataView(bytes.buffer, bytes.byteOffset));
    for (let at = 0; at < wanted.length; at += 8)
    {
        const same = a.getBigUint64(at, true) === b.getBigUint64(at, true)
            || Number.isNaN(a.getFloat64(at, true)) && Number.isNaN(b.getFloat64(at, true))
            || a.getUint32(at + 4) === 0 && b.getUint32(at + 4) === 0
                && Number.isNaN(a.getFloat32(at, true)) && Number.isNaN(b.getFloat32(at, true));
        if (!same)
        {
            return at / 8;
        }
    }
    return -1;
}

test('seeded chains of singles store what the interpreter stores', ()=>{
    const { program, run } = runner();
    let ended = 0;
    for (let seed = 1; seed <= CHAINS; seed++)
    {
        const { code, stored } = chainOf(seed);
        const unit = program(code);
        const next = random(seed * 7919);
        for (let n = 0; n < RUNS; n++)
        {
            const { wanted, got, whole } = run(unit, numbersOf(next), stored);
            assert.equal(differs(wanted, got), -1, `seed ${seed}, run ${n}: ${
                Buffer.from(wanted).toString('hex')} is ${Buffer.from(got).toString('hex')}`);
            ended += whole ? 1 : 0;
        }
    }
    const share = ended / (CHAINS * RUNS);
    assert.ok(share > 0.2 && share < 0.8, `${share} ran to the end, the rest left on the way`);
});

const bits = new Uint32Array(1);
const float = new Float32Array(bits.buffer);
/** @param {number} value */
const bitsOf = value=>{
    float[0] = value;
    return bits[0];
};
/** About a half of a last place: what each has past it, or short of it, the smallest floats
 * cannot hold. */
const HALVES = [1, 1 + 2 ** -23, 1 + 2 ** -20, 1 - 2 ** -24, 1 - 2 ** -20];
const memory = (/** @type {number} */ op, /** @type {number} */ middle,
    /** @type {number} */ at)=>[op, 0x85 | middle << 3, at & 255, at >> 8, 0, 0];

for (const sums of [1, 2])
{
    test(`a product that decides which way ${sums === 1 ? 'the sum' : 'the second sum'} over it`
        + ' rounds decides it at every size', ()=>{
        const { program, run } = runner();
        // fld [0]; fmul [4]; fadd [8]; fadd [12] where there are two; fst qword; fstp dword
        const unit = program([...memory(0xd9, 0, 0), ...memory(0xd8, 1, 4), ...memory(0xd8, 0, 8),
            ...sums === 2 ? memory(0xd8, 0, 12) : [], ...memory(0xdd, 2, OUTPUTS),
            ...memory(0xd9, 3, OUTPUTS + 8)]);
        let ended = 0;
        for (let size = -126; size <= 20; size++)
        {
            for (const past of HALVES)
            {
                for (const sign of [1, -1])
                {
                    // The last sum's other operand, and half of its last place; of the first
                    // of two, which is that half itself, half again.
                    const last = 2 ** size, half = 2 ** (size - 24);
                    const product = sums === 1 ? half : half * 2 ** -24;
                    const factor = 2 ** Math.round(Math.log2(product) / 2);
                    const numbers = new Uint32Array(INPUTS);
                    numbers.set([sign * factor * past, product / factor, sums === 1 ? last : half,
                        last].map(bitsOf));
                    const { wanted, got, whole } = run(unit, numbers, 2);
                    assert.equal(differs(wanted, got), -1,
                        `2^${size}, ${past} of the half, ${sign}`);
                    ended += whole ? 1 : 0;
                }
            }
        }
        assert.ok(ended > 300, `${ended} ran to the end`);
    });
}
