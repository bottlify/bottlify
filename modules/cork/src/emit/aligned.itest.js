/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of an operand's alignment tested once (`alignedAlready`): long mode's 16-byte operands
 * off pointers that are moved, copied, exchanged and loaded anew, on a boundary and off it,
 * translated beside the interpreter, which looks at every one. What a program leaves and where
 * it faults is the same.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CORPUS, compare, program } from '../testing/long-machine.js';
import { regionModule } from '../region-module.js';
import { ifRoom } from '../testing/memory64.js';

/** @param {number} value  as four bytes, low first */
const le = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];
const AT = CORPUS.dataAt + 0x800;
const [RAX, , , RBX, , , RSI, RDI] = Array(8).keys();
const POINTERS = [RAX, RBX, RSI, RDI];
/** `op xmm, [reg + disp8]`, or into it. @param {number[]} op @param {number} reg
 * @param {number} disp */
const at = (op, reg, disp)=>[...op, 0x48 | reg, disp & 255];
/** movaps load and store, movdqa load, addps, pxor; movups, which any address will do. */
const [LOAD, STORE, DQA, ADDPS, PXOR, UPS] = [[0x0f, 0x28], [0x0f, 0x29], [0x66, 0x0f, 0x6f],
    [0x0f, 0x58], [0x66, 0x0f, 0xef], [0x0f, 0x10]];

const POOL = [
    ...POINTERS.flatMap(reg=>[LOAD, STORE, DQA, ADDPS, PXOR, UPS].flatMap(op=>
        [0, 0x10, 0x20, 0x70, -0x10].map(disp=>at(op, reg, disp)))),
    // Off the boundary now and then.
    ...POINTERS.flatMap(reg=>[at(LOAD, reg, 8), at(STORE, reg, 0x14)]),
    // [reg + rcx*8 + 16], rcx small: on a boundary by every other one.
    ...[RBX, RSI].map(reg=>[0x0f, 0x28, 0x4c, 0xc8 | reg, 0x10]),
    ...[[0xb9, ...le(0)], [0xb9, ...le(2)], [0xb9, ...le(3)], [0x48, 0xff, 0xc1]],
    // add and sub of 16 and of 8, lea of itself and of another, mov, xchg, a load, a dword's.
    ...POINTERS.flatMap(reg=>[[0x48, 0x83, 0xc0 | reg, 0x10], [0x48, 0x83, 0xe8 | reg, 0x10],
        [0x48, 0x83, 0xc0 | reg, 8], [0x48, 0x83, 0xe8 | reg, 8],
        [0x48, 0x8d, 0x40 | reg << 3 | reg, 0x20], [0x89, 0xc0 | reg << 3 | reg],
        [0xb8 | reg, ...le(AT)], [0xb8 | reg, ...le(AT + 0x40)], [0xb8 | reg, ...le(AT + 8)]]),
    ...[[RAX, RBX], [RBX, RSI], [RSI, RDI], [RDI, RAX]].flatMap(([to, from])=>[
        [0x48, 0x89, 0xc0 | from << 3 | to], [0x48, 0x8d, 0x40 | to << 3 | from, 0x18],
        [0x48, 0x87, 0xc0 | from << 3 | to]]),
].map(bytes=>Buffer.from(bytes));
/** The pointers on a boundary to begin with. */
const START = POINTERS.flatMap(reg=>[0xb8 | reg, ...le(AT + reg * 0x20)]);

test('an operand off its boundary faults where the interpreter faults it, whatever was tested'
    + ' before', ifRoom(()=>{
    const cases = Array.from({ length: 4000 }, (_, i)=>{
        const one = program(POOL, 0xa116 + i, 6 + i % 21);
        return { ...one, code: Buffer.from(START).toString('hex') + one.code };
    });
    const { failures, stats } = compare(cases, { budget: 100000 });
    assert.deepEqual(failures.slice(0, 20), [], `${failures.length} differences`);
    assert.ok(stats.translated > stats.interpreted, JSON.stringify(stats));
}));

test('one test of a block\'s operands off one pointer, and none at an address the code fixes', ()=>{
    /** Tests of an address's low bits: `local.get addr; i32.const 15; i32.and`.
     * @param {number[][]} code */
    const tests = (...code)=>Buffer.from(regionModule({ code: [...code.flat(), 0xf4], at: 0x1000,
        bits: 64, space: 2 ** 33, ramSize: 2 << 20 }).wasm).toString('latin1')
        .split('\x41\x0f\x71').length - 1;
    const none = tests();
    const saved = [0x10, 0x20, 0x30, -0x40].map(disp=>at(STORE, RAX, disp));
    assert.equal(tests(...saved) - none, 1);
    // Off rsp and a copy of it, moved by what the code says: mov rax, rsp; push rdi; sub rsp, 8.
    assert.equal(tests([0x48, 0x89, 0xe0], ...saved, [0x57], [0x48, 0x83, 0xec, 0x08],
        [0x0f, 0x28, 0x44, 0x24, 0x20]) - none, 1);
    assert.equal(tests(at(LOAD, RBX, 0), at(LOAD, RBX, 8)) - none, 2, 'half a boundary on');
    assert.equal(tests(at(LOAD, RBX, 0), [0x48, 0x8b, 0x1b], at(LOAD, RBX, 0)) - none, 2, 'loaded');
    assert.equal(tests(at(LOAD, RBX, 0), at(LOAD, RSI, 0)) - none, 2, 'another pointer');
    // jz over a nop: another block, which is entered otherwise too.
    assert.equal(tests(at(LOAD, RBX, 0), [0x74, 0x01, 0x90], at(LOAD, RBX, 0)) - none, 2);
    // movaps xmm0, [rip + 9]: 0x1010; and [rip + 10].
    assert.equal(tests([0x0f, 0x28, 0x05, 9, 0, 0, 0]) - none, 0);
    assert.equal(tests([0x0f, 0x28, 0x05, 10, 0, 0, 0]) - none, 1);
});

test('in a loop whose body is written more than once each copy tests for itself', ifRoom(()=>{
    // mov ecx, turns; 1: movaps xmm0, [rax]; movaps [rax + 0x20], xmm0; add rax, step; dec ecx
    // jnz 1b, off a boundary from the first turn, from a later one and never; the copy that goes
    // without tests is for as many turns as a page has.
    const cases = [0, 4, 8].flatMap(off=>[8, 16].flatMap(step=>[3, 300].map(turns=>({
        ...program(POOL, 1, 1), text: `${off} off, by ${step}, ${turns} turns`,
        code: Buffer.from([0xb8 | RAX, ...le(AT + off), 0xb9, ...le(turns), ...at(LOAD, RAX, 0),
            ...at(STORE, RAX, 0x20), 0x48, 0x83, 0xc0, step, 0xff, 0xc9, 0x75, 0xf0])
            .toString('hex') }))));
    for (const budget of [7, 100000])
    {
        const { failures } = compare(cases, { budget });
        assert.deepEqual(failures.slice(0, 9), [], `${failures.length} of ${cases.length}`);
    }
}));

/** mov rcx, turns; L: the body; add each pointer by its step; dec ecx; jnz L.
 * @param {number[]} starts  by pointer, past `AT` @param {number[]} steps
 * @param {number} turns @param {number[][]} body @param {number[]} [rex]  none for 32-bit code */
const loop = (starts, steps, turns, body, rex = [0x48])=>{
    const inside = [...body.flat(), ...steps.flatMap((step, k)=>
        (step === 0 ? [] : [...rex, 0x83, 0xc0 | POINTERS[k], step & 255])), 0xff, 0xc9];
    return [...starts.flatMap((start, k)=>[0xb8 | POINTERS[k], ...le(AT + start)]),
        0xb9, ...le(turns), ...inside, 0x0f, 0x85, ...le(-(inside.length + 6) >>> 0)];
};

test('streams of a loop on a boundary and off it, whatever they step by, fault where the'
    + ' interpreter does', ifRoom(()=>{
    let state = 0x51f7;
    const pick = (/** @type {number} */ n)=>{
        state = Math.imul(state, 1103515245) + 12345 >>> 0;
        return (state >>> 8) % n;
    };
    const one = (/** @type {number[]} */ of)=>of[pick(of.length)];
    const cases = Array.from({ length: 1500 }, (_, i)=>{
        const body = Array.from({ length: 1 + pick(5) }, ()=>at(
            [LOAD, i % 3 === 0 ? LOAD : STORE, DQA, ADDPS, UPS][pick(5)], one(POINTERS),
            one([0, 0, 0x10, 0x20, 0x30, pick(8) === 0 ? 8 : 0x40])));
        // One pointer in eight begins off the boundary, and as many step off it.
        const starts = POINTERS.map(()=>0x20 * pick(8) + (pick(8) === 0 ? one([4, 8, 15]) : 0));
        // Up, from the area's first page on: a loop's reach into a closed one has it checked.
        const steps = POINTERS.map(()=>(pick(8) === 0 ? one([4, 8]) : one([0, 16, 16, 16, 32])));
        return { ...program(POOL, 1, 1), text: `loop ${i}`,
            // Many turns: a loop of a few by a count it sets goes without the window.
            code: Buffer.from(loop(starts, steps, one([2, 300, 300, 600]), body)).toString('hex') };
    });
    for (const budget of [11, 100000])
    {
        const { failures, stats } = compare(cases, { budget });
        assert.deepEqual(failures.slice(0, 5), [], `${failures.length} of ${cases.length}`);
        assert.ok(stats.translated > stats.interpreted, JSON.stringify(stats));
    }
}));

test('a loop\'s streams are looked at ahead of it, not at every turn', ()=>{
    /** The tests in the turns that go without the window's: past the last loop's head.
     * @param {number[]} code @param {32 | 64} bits @param {boolean} [alignedVectors] */
    const inTurns = (code, bits, alignedVectors)=>{
        const { wasm } = regionModule({ code: [...code, 0xf4], at: 0x1000, entry: 0x1000 + 25,
            bits, ramSize: 2 << 20, looseStacks: true, alignedVectors,
            ...bits === 64 ? { space: 2 ** 33 } : {} });
        const text = Buffer.from(wasm).toString('latin1');
        return text.slice(text.lastIndexOf('\x03\x40')).split('\x41\x0f\x71').length - 1;
    };
    const body = [at(LOAD, RAX, 0), at(ADDPS, RBX, 0x10), at(STORE, RSI, 0x20)];
    assert.equal(inTurns(loop([0, 0, 0, 0], [16, 16, 16, 0], 9, body), 64), 0);
    assert.ok(inTurns(loop([0, 0, 0, 0], [16, 8, 16, 0], 9, body), 64) > 0, 'one by eight');
    assert.equal(inTurns(loop([0, 0, 0, 0], [16, 16, 0, 0], 9, body.slice(0, 2)), 64), 0,
        'reads alone');
    // 32-bit code tests where asked.
    assert.equal(inTurns(loop([0, 0, 0, 0], [16, 16, 16, 0], 9, body, []), 32, true), 0);
    assert.ok(inTurns(loop([0, 0, 0, 0], [16, 8, 16, 0], 9, body, []), 32, true) > 0);
    assert.equal(inTurns(loop([0, 0, 0, 0], [16, 8, 16, 0], 9, body, []), 32, false), 0);
});
