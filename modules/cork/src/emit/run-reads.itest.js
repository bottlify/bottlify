/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Flat code over a space's run (`inRun`) as a program has it, no relaxation off: its reads
 * are held against the run's ends, several off one register by one look (`emitGroupChecks`),
 * and those off esp by none. Seeded random programs read and write around both ends, in the
 * middle and off the stack, translated and by the interpreter alone: the same end, the same
 * registers, the same bytes. Outside the run every byte is a value no program wrote, so a
 * read that went there is seen. Reads at addresses of the code's own are looked at once, as the
 * function is entered (`reaches`), against where the run's memory ends by then.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestMachine } from '../testing/machine.js';
import { interpret, blockState } from '../interp.js';
import { Fault } from '../ir.js';
import { regionModule } from '../region-module.js';
import { NULL_RANGE, runReach, writeStackBounds } from '../runtime/layout.js';
import { PageFlag } from '../runtime/pages.js';
import { mapOf } from '../runtime/transfer-checks.js';
import { random } from '../testing/sequences.js';
import { Exit } from './region.js';

const RAM = 2 << 20;
const RANGE_AT = 4 << 20;
const RUN_AT = 32 << 20;
const CODE = 0x100000;
const STACK = 0x180000;
const MIDDLE = 0x140000;
const NAMES = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi'];
const [EAX, , , EBX, ESP, , ESI, EDI] = NAMES.keys();

/** @param {number} value */
const le = value=>[...new Uint8Array(Uint32Array.of(value).buffer)];

/** The operand `[base + index * 4 + disp]`. @param {number} reg @param {number} base
 * @param {number} disp @param {number} [index] */
const at = (reg, base, disp, index = ESP)=>(base === ESP || index !== ESP
    ? [0x84 | reg << 3, (index === ESP ? 0 : 2) << 6 | index << 3 | base, ...le(disp)]
    : [0x80 | reg << 3 | base, ...le(disp)]);

/** @param {() => number} next */
function programOf(next){
    const pick = (/** @type {number[]} */ of)=>of[Math.floor(next() * of.length)];
    const disp = ()=>pick([0, 0, 1, 4, 8, 12, 0x40, 0xfff, -4, -8, -0x40]);
    /** @type {number[]} */
    const bytes = [];
    for (let i = 0; i < 14; i++)
    {
        const [base, reg] = [pick([EBX, EBX, ESI, EDI]), pick([0, 1, 2])];
        bytes.push(.../** @type {(() => number[])[]} */ ([
            ()=>[0x8b, ...at(reg, base, disp())],                    // mov reg, [base+disp]
            ()=>[0x8b, ...at(reg, base, disp())],
            ()=>[0x03, ...at(reg, base, disp())],                    // add reg, [base+disp]
            ()=>[0x0f, 0xb6, ...at(reg, base, disp())],              // movzx reg, byte [base+disp]
            ()=>[0x8b, ...at(reg, base, disp(), 5)],                 // mov reg, [base+ebp*4+disp]
            ()=>[0x89, ...at(reg, base, disp())],                    // mov [base+disp], reg
            ()=>[0x8b, ...at(reg, ESP, pick([0, 4, 0x20, 0x100]))],  // mov reg, [esp+disp]
            ()=>[0x89, ...at(reg, ESP, pick([0, 4, 0x20, 0x100]))],
            ()=>[0x83, 0xc0 | base, pick([4, 0x10, 0xfc])],          // add base, imm8
            ()=>[0x50 | reg, 0x58 | pick([0, 1, 2])],                // push reg; pop other
            ()=>[0x85, 0xc0 | reg << 3 | reg, 0x74, 0x01, 0x90],     // test reg, reg; jz +1; nop
        ])[Math.floor(next() * 11)]());
    }
    return [...bytes, 0xf4];
}

/** @param {() => number} next */
const placeOf = next=>{
    const near = [MIDDLE, MIDDLE, MIDDLE, NULL_RANGE, RAM, 0, 0xfffffff0][Math.floor(next() * 7)];
    return near + Math.floor(next() * 12) * 4 - 16;
};

/** @param {number[]} code @param {number[]} registers
 * @param {number} [eip]  where it stands @param {boolean} [flat]  over a run, else by the
 *     frame table */
function machineOf(code, registers, eip = CODE, flat = true){
    const m = createTestMachine({ ramSize: RAM, precise: false, looseStacks: true,
        rangeAt: RANGE_AT, ...flat ? { runAt: RUN_AT } : {} });
    if (flat)
    {
        const bytes = new Uint8Array(m.memory.buffer);
        bytes.fill(0xa5, RUN_AT - 0x20000, RUN_AT);
        bytes.fill(0xa5, RUN_AT + RAM);
    }
    // With no stack of a known place every access off esp is looked at.
    writeStackBounds(new DataView(m.memory.buffer), m.layout, STACK - 0x10000, STACK + 0x10000);
    m.pages.markRange(0, NULL_RANGE, PageFlag.INACCESSIBLE);
    m.write(MIDDLE - 0x100, Array.from({ length: 0x2000 }, (_, i)=>i * 37 + 11 & 0xff));
    m.write(NULL_RANGE, Array.from({ length: 0x1200 }, (_, i)=>i * 53 + 5 & 0xff));
    m.write(RAM - 0x1200, Array.from({ length: 0x1200 }, (_, i)=>i * 29 + 3 & 0xff));
    m.write(CODE, code);
    registers.forEach((value, i)=>m.setReg(NAMES[i], value));
    new DataView(m.memory.buffer).setUint32(m.layout.eip, eip, true);
    return m;
}

/** The interpreter from where a machine stands to its end. @param {ReturnType<typeof machineOf>} m */
function finish(m){
    const state = blockState({ memory: m.memory, layout: m.layout });
    state.syncIn();
    let end = 'halt';
    try
    {
        interpret(state, 5000);
    }
    catch (e){
        if (!(e instanceof Fault))
        {
            throw e;
        }
        end = `fault ${e.vector} at ${e.eip.toString(16)}`;
    }
    state.syncOut();
    return end;
}

/** @param {ReturnType<typeof machineOf>} m */
const seen = m=>({ registers: NAMES.map(name=>m.reg(name)), low: m.read(NULL_RANGE, 0x1200),
    middle: m.read(MIDDLE - 0x100, 0x2000), stack: m.read(STACK - 0x100, 0x400),
    high: m.read(RAM - 0x1200, 0x1200) });

test('flat reads around a run\'s ends, translated and interpreted, end the same', ()=>{
    const next = random(0x51ab);
    let whole = 0;
    let left = 0;
    for (let trial = 0; trial < 400; trial++)
    {
        const code = programOf(next);
        const registers = NAMES.map((_, i)=>(i === ESP ? STACK : i === 5 ? Math.floor(next() * 3)
            : i === EAX ? 0 : placeOf(next)));
        const alone = machineOf(code, registers);
        const expected = finish(alone);
        const m = machineOf(code, registers);
        const exit = m.translate(CODE).run(CODE);
        // Any other way out is before an instruction, which the host makes by itself: one in
        // the run's last bytes faults here and not there.
        const end = exit.kind === Exit.HALT ? 'halt' : finish(m);
        const what = `trial ${trial}: ${Buffer.from(code).toString('hex')}`;
        assert.equal(end, expected, what);
        assert.deepEqual(seen(m), seen(alone), what);
        whole += Number(exit.kind === Exit.HALT);
        left += Number(expected !== 'halt');
    }
    assert.ok(whole > 50, `${whole} programs ran to their halt translated`);
    assert.ok(left > 100, `${left} programs met an end of the run`);
});

/**
 * Blocks that read and write off registers one of them takes off esp: on the way from there
 * such a register is the stack, and entered at a later block it is whatever it holds.
 *
 * @param {() => number} next
 */
function handedOf(next){
    const pick = (/** @type {number[]} */ of)=>of[Math.floor(next() * of.length)];
    /** @type {number[]} */
    const bytes = [];
    for (let block = 0; block < 4; block++)
    {
        for (let i = 0; i < 4; i++)
        {
            const [base, reg] = [pick([EBX, ESI, EDI]), pick([0, 1, 2])];
            const disp = pick([0, 4, 8, 0x10]);
            bytes.push(.../** @type {(() => number[])[]} */ ([
                ()=>[0x8d, ...at(base, ESP, disp)],                  // lea base, [esp+disp]
                ()=>[0x8b, ...at(reg, base, disp)],                  // mov reg, [base+disp]
                ()=>[0x8b, ...at(reg, base, disp)],
                ()=>[0x89, ...at(reg, base, disp)],                  // mov [base+disp], reg
                ()=>[0x8b, ...at(reg, ESP, disp)],                   // mov reg, [esp+disp]
                ()=>[0x89, ...at(reg, ESP, disp)],
                ()=>[0x50 | reg, 0x58 | pick([0, 1, 2])],            // push reg; pop other
            ])[Math.floor(next() * 7)]());
        }
        bytes.push(0x85, 0xed, 0x75, 0x7f);                          // test ebp, ebp; jnz away
    }
    return [...bytes, 0xf4, ...Array(0x100).fill(0xf4)];
}

test('a register one block takes off esp is looked at where a later block is entered', ()=>{
    const next = random(0xe5b);
    let whole = 0;
    let left = 0;
    for (let trial = 0; trial < 60; trial++)
    {
        const code = handedOf(next);
        const registers = NAMES.map((_, i)=>(i === ESP ? STACK : i === 5 || i === EAX ? 0
            : placeOf(next)));
        const { labels } = machineOf(code, registers).translate(CODE).translation;
        for (const eip of mapOf(labels).keys())
        {
            const alone = machineOf(code, registers, eip);
            const expected = finish(alone);
            const m = machineOf(code, registers, eip);
            const exit = m.translate(CODE).run(eip);
            const end = exit.kind === Exit.HALT ? 'halt' : finish(m);
            const what = `trial ${trial} at ${eip.toString(16)}: `
                + Buffer.from(code.slice(0, 160)).toString('hex');
            assert.equal(end, expected, what);
            assert.deepEqual(seen(m), seen(alone), what);
            whole += Number(exit.kind === Exit.HALT && eip !== CODE);
            left += Number(expected !== 'halt' && eip !== CODE);
        }
    }
    assert.ok(whole > 60 && left > 40, JSON.stringify({ whole, left }));
});

test('a store through such a register finds its page closed, by the frame table too', ()=>{
    // mov eax, [esp+16]; lea ecx, [esp+12]; test ebp, ebp; jnz +3; mov [ecx+4], eax; hlt; hlt
    const code = [0x8b, 0x44, 0x24, 0x10, 0x8d, 0x4c, 0x24, 0x0c, 0x85, 0xed, 0x75, 0x04,
        0x89, 0x41, 0x04, 0xf4, 0xf4];
    for (const flat of [true, false])
    {
        const registers = NAMES.map((_, i)=>(i === ESP ? STACK : i === 1 ? 0x100 : 0x5a));
        const m = machineOf(code, registers, CODE + 12, flat);
        const exit = m.translate(CODE).run(CODE + 12);
        assert.notEqual(exit.kind, Exit.HALT, `flat ${flat}: the closed page is met`);
        assert.equal(finish(m), `fault 13 at ${(CODE + 12).toString(16)}`);
    }
});

/**
 * A loop of several blocks over a pointer, a turn's reads off it in more than one block, so a
 * look at the run's ends in one serves the next, and a way between them that moves the pointer
 * and so needs a look of its own (an entry test), by more than the look's margin at the end.
 *
 * @param {() => number} next
 */
function loopOf(next){
    const pick = (/** @type {number[]} */ of)=>of[Math.floor(next() * of.length)];
    const near = ()=>pick([0, 1, 2, 3]);
    const load = ()=>[0x8a, ...at(pick([0, 1, 2]), EBX, near())];     // mov r8, [ebx+disp]
    const jump = (/** @type {number[]} */ over)=>[pick([0x74, 0x75, 0x72, 0x73]), over.length,
        ...over];
    const compare = ()=>[0x80, pick([0xf8, 0xf9, 0xfa]), pick([0x5e, 0x80, 0])]; // cmp r8, imm8
    const add = ()=>[0x0f, 0xb6, 0xc0 | pick([0, 1, 2]), 0x01, 0xc6]; // movzx eax, r8; add esi, eax
    const step = pick([1, 0x20, 0x40]);
    const past = [...add(), ...next() < 0.5 ? load() : []];
    // add ebx, step; jmp past
    const moved = [0x83, 0xc3, step, ...next() < 0.7 ? [0xeb, past.length] : []];
    const body = [...load(), ...compare(), ...jump([...load(), ...compare(), ...jump(moved)]),
        ...past, ...load(), 0x43];
    const count = [0x4f, 0x75];                                       // dec edi; jnz head
    return [...body, ...count, -(body.length + count.length + 1) & 0xff, 0xf4];
}

for (const part of [0, 1])
{
    test('a loop whose reads share a look across its blocks ends as interpreted, two turns a wasm'
        + ` turn (${part + 1} of 2)`, ()=>{
        const next = random(0x7a11);
        let ran = 0;
        let left = 0;
        for (let trial = 0; trial < 1200; trial++)
        {
            const code = loopOf(next);
            const place = trial % 4 === 0 ? MIDDLE : RAM - 2 - Math.floor(next() * 200);
            const registers = NAMES.map((_, i)=>(i === ESP ? STACK : i === EBX ? place
                : i === EDI ? 1 + Math.floor(next() * 40) : Math.floor(next() * 2 ** 31)));
            if ((trial >> 2) % 2 !== part)
            {
                continue;
            }
            const alone = machineOf(code, registers);
            const expected = finish(alone);
            const m = machineOf(code, registers);
            const exit = m.translate(CODE).run(CODE);
            const end = exit.kind === Exit.HALT ? 'halt' : finish(m);
            const what = `trial ${trial}: ${Buffer.from(code).toString('hex')}`;
            assert.equal(end, expected, what);
            assert.deepEqual(seen(m), seen(alone), what);
            ran += Number(exit.kind === Exit.HALT);
            left += Number(expected !== 'halt');
        }
        assert.ok(ran > 50, `${ran} loops ran to their end translated`);
        assert.ok(left > 100, `${left} loops ran off the run`);
    });
}

test('the head of a loop whose reads share a look is emitted once a turn of the two', ()=>{
    // cmp byte [ebx], 5Eh; jne; mov al, [ebx+1]; ... mov al, [ebx+1]; inc ebx; test al, al; jne
    const scan = [0x8a, 0x0b, 0x80, 0xf9, 0x5e, 0x75, 0x03, 0x8a, 0x43, 0x01, 0x01, 0xce,
        0x8a, 0x43, 0x01, 0x43, 0x84, 0xc0, 0x75, 0xec, 0xf4];
    let heads = 0;
    regionModule({ code: scan, at: CODE, looseStacks: true, ramSize: RAM,
        run: { at: RUN_AT, bytes: RAM }, expansion: ({ eip })=>{
            heads += Number(eip === CODE);
        } });
    assert.equal(heads, 2, 'the loop\'s head is emitted once a turn of the two');
});

/** A program that reads and writes at addresses of its own, some past a branch.
 * @param {() => number} next */
function fixedOf(next){
    const pick = (/** @type {number[]} */ of)=>of[Math.floor(next() * of.length)];
    const place = ()=>pick([MIDDLE, MIDDLE, MIDDLE, NULL_RANGE, RAM / 2 - 4, RAM - 20])
        + Math.floor(next() * 5) + (next() < 0.05 ? pick([-8, 16]) : 0);
    /** @type {number[]} */
    const reads = [];
    /** @type {number[]} */
    const bytes = [];
    for (let i = 0; i < 9; i++)
    {
        const [reg, address] = [pick([0, 1, 2]), place()];
        const fixed = [reg << 3 | 5, ...le(address)];
        const [one, size] = /** @type {[number[], number][]} */ ([
            [[0x8b, ...fixed], 4], [[0x03, ...fixed], 4],            // mov / add reg, [address]
            [[0x0f, 0xb6, ...fixed], 1],                             // movzx reg, byte [address]
            [[0x39, ...fixed], 4],                                   // cmp [address], reg
            [[0x0f, 0x10, 5, ...le(address)], 16],                   // movups xmm0, [address]
            [[0x89, reg << 3 | 5, ...le(MIDDLE + i * 4)], 0],        // mov [middle], reg
        ])[Math.floor(next() * 6)];
        size > 0 && reads.push(address, address + size);
        // test ebx, ebx; jz over
        bytes.push(...next() < 0.3 ? [0x85, 0xdb, 0x74, one.length] : [], ...one);
    }
    return { code: [...bytes, 0xf4], reads };
}

test('reads at the code\'s own addresses, looked at once as the function is entered, end as'
    + ' interpreted, wherever the run\'s memory ends by then', ()=>{
    const next = random(0xf17ed);
    const ends = { whole: 0, left: 0, short: 0 };
    for (let trial = 0; trial < 900; trial++)
    {
        const { code, reads } = fixedOf(next);
        const registers = NAMES.map((_, i)=>(i === ESP ? STACK : i === EBX ? trial & 1
            : Math.floor(next() * 2 ** 31)));
        const alone = machineOf(code, registers);
        const expected = finish(alone);
        const what = `trial ${trial}: ${Buffer.from(code).toString('hex')}`;
        const top = trial % 3 === 0 ? RAM / 2 : RAM;
        for (const frameFallback of [0, 2])
        {
            const m = machineOf(code, registers);
            new DataView(m.memory.buffer).setUint32(
                /** @type {number} */ (m.layout.runTop), runReach(top), true);
            const exit = m.translate(CODE, { frameFallback }).run(CODE);
            const end = exit.kind === Exit.HALT ? 'halt' : finish(m);
            assert.equal(end, expected, what);
            assert.deepEqual(seen(m), seen(alone), what);
            const inside = Math.max(0, ...reads) <= top;
            ends.whole += Number(exit.kind === Exit.HALT);
            ends.left += Number(expected !== 'halt');
            ends.short += Number(top < RAM && !inside);
            // With ebx 1 every read runs: one past the memory's end must have been left.
            assert.ok(inside || !(trial & 1) || exit.kind !== Exit.HALT, `${what}: looked at`);
            if (frameFallback === 0 && inside && !reads.some(low=>low < NULL_RANGE + 16))
            {
                assert.equal(exit.kind, Exit.HALT, `${what}: every read in the run, none left`);
            }
        }
    }
    assert.ok(ends.whole > 300 && ends.left > 50 && ends.short > 100, JSON.stringify(ends));
});

for (const bounded of [false, true])
{
    test(`a switch's table is read where the run's memory reaches it alone, its bound test ${
        bounded ? 'taken in' : 'none'}`, ()=>{
        // The cases read their own words of the table (`casesByEntry`, `emitFusedSwitch`).
        const table = RAM * 3 / 4;
        // and eax, 3, or cmp eax, 3; ja the hlt; jmp [table + eax*4]
        const head = [...bounded ? [0x83, 0xf8, 3, 0x77, 7 + 4 * 8] : [0x83, 0xe0, 3],
            0xff, 0x24, 0x85, ...le(table)];
        // Four of add ebx, n; jmp the hlt
        const cases = [1, 20, 300, 4000].flatMap((by, k)=>
            [0x81, 0xc3, ...le(by), 0xeb, (3 - k) * 8]);
        const code = [...head, ...cases, 0xf4];
        for (let index = 0; index < 4; index++)
        {
            const registers = NAMES.map((_, i)=>(i === ESP ? STACK : i === EAX ? index : 0));
            const made = ()=>{
                const m = machineOf(code, registers);
                m.write(table, [0, 1, 2, 3].flatMap(k=>le(CODE + head.length + 8 * k)));
                return m;
            };
            const alone = made();
            assert.equal(finish(alone), 'halt');
            for (const frameFallback of [0, 2])
            {
                for (const top of [RAM, RAM / 2])
                {
                    const m = made();
                    const translated = m.translate(CODE, { frameFallback });
                    new DataView(m.memory.buffer).setUint32(
                        /** @type {number} */ (m.layout.runTop), runReach(top), true);
                    const { kind } = translated.run(CODE);
                    assert.equal(kind === Exit.HALT, top === RAM, `case ${index}, ${top}`);
                    kind === Exit.HALT || finish(m);
                    assert.deepEqual(seen(m), seen(alone));
                }
            }
        }
    });
}

test('reads off one register look at the run\'s ends once, reads off esp never', ()=>{
    /** Times the code takes the null range off an address: `i32.const 65536; i32.sub`.
     * @param {number[]} code */
    const looks = code=>Buffer.from(regionModule({ code, at: CODE, looseStacks: true,
        ramSize: RAM, run: { at: RUN_AT, bytes: RAM } }).wasm).toString('latin1')
        .split('\x41\x80\x80\x04\x6b').length - 1;
    const read = (/** @type {number} */ base, /** @type {number} */ disp)=>
        [0x8b, ...at(EAX, base, disp)];
    const none = looks([0xf4]);
    assert.equal(looks([...read(EBX, 0), 0xf4]) - none, 1);
    assert.equal(looks([...read(EBX, 0), ...read(EBX, 4), ...read(EBX, 0x40), 0xf4]) - none, 1);
    assert.equal(looks([...read(EBX, 0), ...read(ESI, 0), 0xf4]) - none, 2);
    assert.equal(looks([...read(ESP, 0), ...read(ESP, 8), 0xf4]) - none, 0);
    // mov eax, [address], three at the code's own addresses, and two.
    const own = (/** @type {number} */ address)=>[0x8b, 0x05, ...le(address)];
    const three = [0, 0x100, 0x8000].flatMap(by=>own(MIDDLE + by));
    assert.equal(looks([...three, 0xf4]) - none, 0);
    assert.equal(looks([...three.slice(0, 12), 0xf4]) - none, 2);
});
