/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Quadwords on the x87 stack, loaded and stored as integers and moved about between: a seeded
 * program cut in two at each of its instructions, the second region run into the state the first
 * left, answers as the interpreter does, which takes an instruction at a time and has no regions.
 *
 * Cut in two, and not in more: a region between that moves registers and neither loads nor stores
 * a quadword for another keeps no marks (`quadwordCrosses`), and what it moved is a double.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blockState, interpret } from '../interp.js';
import { createTestMachine } from '../testing/machine.js';
import { random } from '../testing/sequences.js';

const [CODE, DATA, OUT] = [0x1000, 0x8000, 0x8800];
/** Where the second region begins. */
const SECOND = 0x2000;
const PROGRAMS = 40;
const address = (/** @type {number} */ at)=>[at & 0xff, at >> 8 & 0xff, 0, 0];

/** One program: its instructions, no more on the stack than it holds.
 * @param {() => number} next */
function program(next){
    const below = (/** @type {number} */ n)=>Math.floor(next() * n);
    /** @type {number[][]} */
    const list = [];
    let depth = 0;
    let stored = 0;
    for (let count = 12 + below(20); count > 0 || depth > 0; count--)
    {
        const from = address(DATA + below(16) * 8);
        const to = address(OUT + stored % 64 * 8);
        const kind = count <= 0 ? 0 : below(12);
        if (depth > 0 && kind < 3)
        {
            stored++;
            // fistp, now and then fisttp, a quadword.
            list.push(kind === 1 && count > 0 ? [0xdd, 0x0d, ...to] : [0xdf, 0x3d, ...to]);
            depth--;
        }
        else if (depth > 1 && kind < 6)
        {
            // fxch, or fstp to another register.
            const other = 1 + below(depth - 1);
            list.push(kind < 5 ? [0xd9, 0xc8 + other] : [0xdd, 0xd8 + other]);
            depth -= kind < 5 ? 0 : 1;
        }
        else if (depth > 0 && depth < 7 && kind === 6)
        {
            list.push([0xd9, 0xc0 + below(depth)]); // fld st(i)
            depth++;
        }
        else if (depth < 7)
        {
            // fild a quadword, or fld1, fild a dword, fld a double.
            list.push(kind < 11 ? [0xdf, 0x2d, ...from]
                : pick(next, [[0xd9, 0xe8], [0xdb, 0x05, ...from], [0xdd, 0x05, ...from]]));
            depth++;
        }
    }
    return list;
}
/** @template T @param {() => number} next @param {T[]} list */
function pick(next, list){
    return list[Math.floor(next() * list.length)];
}

/** @param {() => number} next */
const operands = next=>new BigInt64Array(16).map((_, k)=>(k % 4 === 3
    // A double of no more than it holds, as an instruction here loads one.
    ? new BigInt64Array(new Float64Array([Math.floor(next() * 1e6)]).buffer)[0]
    : BigInt.asIntN(64, BigInt(Math.floor(next() * 2 ** 32)) << 32n
        | BigInt(Math.floor(next() * 2 ** 32)))));

/** @param {BigInt64Array} data */
function machine(data){
    const m = createTestMachine();
    const view = new DataView(m.memory.buffer);
    view.setUint8(m.layout.x87Empty, 0xff);
    view.setUint16(m.layout.x87Control, 0x37f, true);
    m.write(DATA, new Uint8Array(data.buffer));
    m.setReg('esp', 0x80000);
    return { m, stored: ()=>new BigInt64Array(
        Uint8Array.from(m.read(OUT, 64 * 8)).buffer) };
}

test(`${PROGRAMS} programs that move quadwords, cut in two, store what the interpreter does`, ()=>{
    let whole = 0;
    for (let seed = 1; seed <= PROGRAMS; seed++)
    {
        const next = random(seed);
        const list = program(next);
        const data = operands(next);

        const reference = machine(data);
        reference.m.write(CODE, [...list.flat(), 0xf4]);
        const state = blockState({ memory: reference.m.memory, layout: reference.m.layout });
        state.syncIn();
        state.eip = CODE;
        interpret(state, 1000);
        state.syncOut();
        const wanted = reference.stored();
        whole += wanted.filter(value=>data.includes(value)
            && BigInt(Number(value)) !== value).length;

        for (let at = 1; at < list.length; at++)
        {
            const cut = machine(data);
            cut.m.write(CODE, [...list.slice(0, at).flat(), 0xf4]);
            cut.m.write(SECOND, [...list.slice(at).flat(), 0xf4]);
            assert.equal(cut.m.runProgram(CODE).kind, 3, `seed ${seed}`);
            assert.equal(cut.m.runProgram(SECOND).kind, 3, `seed ${seed}`);
            assert.deepEqual(cut.stored(), wanted, `seed ${seed}, cut after ${at}`);
        }
    }
    assert.ok(whole > PROGRAMS, `${whole} quadwords no double holds came out whole`);
});
