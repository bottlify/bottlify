/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The interpreter tier in wasm against the JavaScript interpreter, its
 * reference: generated programs of the integer instructions it runs, each run
 * on both from the same state, every register, the flags word and the data
 * compared; and the ways a run ends -- an instruction left to the JavaScript
 * tier, a fault, a store into translated code, a hot start, an entry, the trap
 * port, a halt. The hardware corpus judges it in `interp-wasm.itest.js`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Fault, Unsupported, blockState, interpret } from './interp.js';
import {
    HOT_SLOTS, INSTRUCTION_READER_AT, WASM_INTERPRETER_AREA, WASM_INTERPRETER_STATICS_AT, WasmExit,
    createWasmInterpreter,
} from './interp-wasm.js';
import { SOURCE_SHA256 } from './interp-wasm.bytes.js';
import { SOURCE_SHA256 as SOURCE_SHA256_LONG } from './interp-wasm64.bytes.js';
import { SOURCE_SHA256 as SOURCE_SHA256_SPACE } from './interp-wasm-space.bytes.js';
import { SOURCE_SHA256 as SOURCE_SHA256_M64 } from './interp-wasm-m64.bytes.js';
import { SOURCE_SHA256 as SOURCE_SHA256_SPACE_M64 } from './interp-wasm-space-m64.bytes.js';
import { PAGE, Tables, executorBytes, executorLayout, ownLayout, pagesFor, tablesSize, HASH_NEAR }
    from './runtime/layout.js';
import { PageFlag, createPageTable } from './runtime/pages.js';
import { Kind, eflagsOf, kindOf } from './emit/flags.js';
import { nextSlot, slotOf } from './runtime/entries.js';

const RAM = 1 << 20;
const CODE = 0x1000;
const DATA = 0x8000;
const STACK = 0x20000;
const ARITH = 0x8d5;
const TRAP_PORT = 0xb077;

test('the module is built from the source beside it', ()=>{
    // Line ends as the repository keeps them: a checkout made before
    // .gitattributes pinned them may still hold CRLF, which the compiler ignores.
    const source = readFileSync(new URL('./interp-wasm.c', import.meta.url), 'utf8')
        .replaceAll('\r\n', '\n');
    const digest = createHash('sha256').update(source).digest('hex');
    for (const built of [SOURCE_SHA256, SOURCE_SHA256_LONG, SOURCE_SHA256_SPACE, SOURCE_SHA256_M64,
        SOURCE_SHA256_SPACE_M64])
    {
        assert.equal(digest, built, 'interp-wasm.c changed: run scripts/build-interp-wasm.mjs');
    }
});

/** A machine in cork's own layout, the tier over it, and the JavaScript interpreter's state. */
function machine(){
    const layout = ownLayout({ ramSize: RAM, hashSlots: 1 << 16 });
    const area = layout.tables + tablesSize(layout);
    const pages = pagesFor(layout, tablesSize(layout) + WASM_INTERPRETER_AREA);
    const memory = new WebAssembly.Memory({ initial: pages, maximum: pages });
    const table = createPageTable(memory, layout);
    const tier = createWasmInterpreter({ memory, layout,
        statics: WASM_INTERPRETER_STATICS_AT, area, hotThreshold: 2,
        trapPort: TRAP_PORT, parkBase: 0x100000 });
    assert.ok(tier, 'the tier runs over cork\'s own layout');
    const bytes = new Uint8Array(memory.buffer);
    const view = new DataView(memory.buffer);
    return { layout, memory, table, tier, bytes, view, area, off: 0 };
}

/**
 * Two executors over one memory: the first in cork's own layout, the second
 * in its state page past the first's areas, each with a tier of its own and
 * its program, data and stack `off` bytes into guest RAM.
 */
function executors(){
    const own = ownLayout({ ramSize: RAM, hashSlots: 1 << 16 });
    const first = pagesFor(own, tablesSize(own) + WASM_INTERPRETER_AREA);
    const base = first * PAGE;
    const second = executorLayout(own, base);
    const pages = first + Math.ceil((executorBytes(own) + WASM_INTERPRETER_AREA) / PAGE);
    const memory = new WebAssembly.Memory({ initial: pages, maximum: pages });
    const bytes = new Uint8Array(memory.buffer);
    const view = new DataView(memory.buffer);
    // The second's program, data and stack in another 64 KiB of RAM: a program
    // changes the data's pointer by its bh alone, which keeps it in its own.
    return [[own, 0, 0], [second, base, 0x40000]].map(([layout, stateBase, off])=>{
        const at = /** @type {import('../../core/src/layers/cpu/engine.js').StateLayout} */ (layout);
        const area = at.tables + tablesSize(at);
        const tier = createWasmInterpreter({ memory, layout: at, area, hotThreshold: 2,
            statics: /** @type {number} */ (stateBase) + WASM_INTERPRETER_STATICS_AT,
            trapPort: TRAP_PORT, parkBase: 0x100000 });
        assert.ok(tier);
        return { layout: at, memory, table: createPageTable(memory, at), tier, bytes, view, area,
            off: /** @type {number} */ (off) };
    });
}

/** @param {number} value */
const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];

/** A little deterministic generator. @param {number} seed */
function random(seed){
    let s = seed >>> 0;
    return (/** @type {number} */ n)=>{
        s = (Math.imul(s, 1103515245) + 12345) >>> 0;
        return (s >>> 8) % n;
    };
}

/** Operand values that sit on the edges the flags turn on. */
const EDGES = [0, 1, 2, 0x7f, 0x80, 0xff, 0x100, 0x7fff, 0x8000, 0xffff, 0x10000, 0x7fffffff,
    0x80000000, 0x80000001, 0xfffffffe, 0xffffffff, 0x12345678, 0xdeadbeef, 31, 32, 33, 8, 16];

/**
 * One generated instruction: its bytes. `ebx` points at the data, so `[ebx+d8]`
 * reaches it; every integer form the tier runs is here, with a form of the
 * JavaScript tier's among them now and then (the float forms have
 * `interp-wasm-float.test.js`).
 *
 * @param {(n: number) => number} next
 * @returns {number[]}
 */
function instruction(next){
    const reg = ()=>[0, 1, 2, 5, 6, 7][next(6)];
    const rm = ()=>(next(3) === 0 ? [0x43 | reg() << 3, next(64) & ~3]
        : [0xc0 | reg() << 3 | reg()]);
    const modrm = (/** @type {number} */ g)=>(next(3) === 0 ? [0x43 | g << 3, next(64) & ~3]
        : [0xc0 | g << 3 | reg()]);
    const imm8 = ()=>next(256);
    const imm32 = ()=>u32(EDGES[next(EDGES.length)] ^ (next(4) === 0 ? next(1 << 16) : 0));
    const prefix = ()=>(next(4) === 0 ? [0x66] : []);
    switch (next(40))
    {
        case 0: case 1: case 2: case 3:
            // add or adc sbb and sub xor cmp, every form.
            return [...prefix(), (next(8) << 3) | next(4), ...rm()];
        case 4:
            return [(next(8) << 3) | 4, imm8()];
        case 5:
        {
            // The accumulator form: its immediate is as wide as the operand.
            const word = prefix();
            return [...word, (next(8) << 3) | 5, ...imm32().slice(0, word.length > 0 ? 2 : 4)];
        }
        case 6:
            return [0x81, ...modrm(next(8)), ...imm32()];
        case 7:
            return [0x83, ...modrm(next(8)), imm8()];
        case 8:
            return [0x80, ...modrm(next(8)), imm8()];
        case 9: case 10:
        {
            // Shifts and rotates by 1, by an immediate, by cl.
            const op = [0xc0, 0xc1, 0xd0, 0xd1, 0xd2, 0xd3][next(6)];
            const bytes = [...prefix(), op, ...modrm(next(8))];
            return op < 0xc2 ? [...bytes, next(40)] : bytes;
        }
        case 11:
            // test not neg mul imul div idiv
            return [...prefix(), 0xf6 | next(2), ...modrm(2 + next(6))];
        case 12:
            return [0xf7, ...modrm(0), ...imm32()];
        case 13:
            return [...prefix(), 0x0f, 0xaf, ...rm()];
        case 14:
            return [0x69, ...rm(), ...imm32()];
        case 15:
            return [0x6b, ...rm(), imm8()];
        case 16:
            return [...prefix(), 0x0f, [0xb6, 0xb7, 0xbe, 0xbf][next(4)], ...rm()];
        case 17:
            return [0x0f, 0x90 | next(16), ...modrm(0)];
        case 18:
            return [...prefix(), 0x0f, 0x40 | next(16), ...rm()];
        case 19:
            return [...prefix(), 0x40 | reg(), ...[]];
        case 20:
            return [...prefix(), 0xfe | next(2), ...modrm(next(2))];
        case 21:
            return [...prefix(), 0x0f, [0xa3, 0xab, 0xb3, 0xbb][next(4)], ...rm()];
        case 22:
            return [...prefix(), 0x0f, 0xba, ...modrm(4 + next(4)), imm8()];
        case 23:
            return [...prefix(), 0x0f, 0xbc | next(2), ...rm()];
        case 24:
            return [...prefix(), 0x0f, [0xa4, 0xac][next(2)], ...rm(), next(40)];
        case 25:
            return [...prefix(), 0x0f, [0xa5, 0xad][next(2)], ...rm()];
        case 26:
            return [...prefix(), 0x0f, 0xb0 | next(2), ...rm()];
        case 27:
            return [...prefix(), 0x0f, 0xc0 | next(2), ...rm()];
        case 28:
            return [[0x9e, 0x9f, 0xf5, 0xf8, 0xf9, 0x98, 0x99][next(7)]];
        case 29:
            // pushf; pop reg -- the flags word into a register the comparison sees.
            return [0x9c, 0x58 | reg()];
        case 30:
            return [0x86 | next(2), ...rm()];
        case 31:
            return [...prefix(), 0x88 | next(4), ...rm()];
        case 32:
            return [0xb8 | reg(), ...imm32()];
        case 33:
            // A forward branch over a mov, taken or not.
            return [0x70 | next(16), 5, 0xb8 | reg(), ...imm32()];
        case 34:
            return [0x0f, 0x80 | next(16), 5, 0, 0, 0, 0xb8 | reg(), ...imm32()];
        case 35:
            return [0x0f, 0xc8 | reg()];
        case 36:
            // lea with a base, an index and a scale.
            return [0x8d, 0x44 | reg() << 3, next(4) << 6 | reg() << 3 | 3, imm8()];
        case 37:
            // push and pop through the stack.
            return [0x50 | reg(), 0x58 | reg()];
        case 38:
            // A 16-bit address: the JavaScript tier's.
            return [0x67, 0x90];
        default:
            return [0x90];
    }
}

/**
 * Sets the machine to a program's start: registers, flags, data, code.
 *
 * @param {ReturnType<typeof machine>} m @param {number[]} code
 * @param {(n: number) => number} next
 */
function reset(m, code, next, { clear = true } = {}){
    const { bytes, view, layout, off } = m;
    bytes.fill(0, layout.regs, layout.regs + 512);
    if (clear)
    {
        bytes.fill(0, layout.ramBase, layout.ramBase + RAM);
    }
    bytes.set(code, layout.ramBase + CODE + off);
    for (let i = 0; i < 64; i += 4)
    {
        view.setUint32(layout.ramBase + DATA + off + i, EDGES[next(EDGES.length)] ^ next(1 << 20),
            true);
    }
    for (let r = 0; r < 8; r++)
    {
        view.setUint32(layout.regs + r * 4, EDGES[next(EDGES.length)] ^ next(4), true);
    }
    view.setUint32(layout.regs + 3 * 4, DATA + off, true);
    view.setUint32(layout.regs + 4 * 4, STACK + off, true);
    view.setUint32(layout.eflags, 2 | next(0x1000) & ARITH, true);
    view.setUint16(layout.x87Control, 0x37f, true);
    view.setUint8(layout.x87Empty, 0xff);
    view.setUint32(layout.eip, CODE + off, true);
}

/** What a run leaves: registers, eip, the arithmetic flags, the data, the stack's top. */
function outcome(/** @type {ReturnType<typeof machine>} */ m, /** @type {string} */ ended){
    const { view, layout, bytes, off } = m;
    const data = layout.ramBase + DATA + off;
    const stack = layout.ramBase + STACK + off;
    return {
        ended,
        regs: Array.from({ length: 8 }, (_, r)=>view.getUint32(layout.regs + r * 4, true)),
        eip: view.getUint32(layout.eip, true),
        flags: eflagsOf(view, layout) & ARITH,
        data: Array.from(bytes.subarray(data, data + 128)),
        stack: Array.from(bytes.subarray(stack - 64, stack)),
    };
}

/**
 * How a run that threw ended: a fault by its vector, an instruction with no model
 * (a program that stored over its own code runs into anything) by its name.
 *
 * @param {unknown} e
 */
function ending(e){
    if (e instanceof Fault)
    {
        return `fault ${e.vector}`;
    }
    if (e instanceof Unsupported)
    {
        return `unsupported ${e.op}`;
    }
    throw e;
}

/** Runs to the halt on the JavaScript interpreter alone. */
function runJs(/** @type {ReturnType<typeof machine>} */ m){
    const state = blockState({ memory: m.memory, layout: m.layout });
    state.syncIn();
    let ended;
    try
    {
        interpret(state, 10_000);
        ended = state.halted ? 'halt' : 'budget';
    }
    catch (e){
        ended = ending(e);
        state.eip = /** @type {{ eip: number }} */ (e).eip;
    }
    state.syncOut();
    return outcome(m, ended);
}

/** Runs to the halt on the wasm tier, the JavaScript interpreter taking what it leaves. */
function runWasm(/** @type {ReturnType<typeof machine>} */ m){
    const step = wasmSteps(m, 10_000);
    for (;;)
    {
        const result = step();
        if (result !== null)
        {
            return result;
        }
    }
}

/**
 * The same run a tier's run at a time, each of at most `slice` instructions:
 * a step answers the outcome once the run is over, null till then.
 *
 * @param {ReturnType<typeof machine>} m @param {number} slice
 */
function wasmSteps(m, slice){
    const state = blockState({ memory: m.memory, layout: m.layout });
    let left = 10_000;
    return ()=>{
        const code = m.tier.run(Math.min(left, slice));
        left -= m.tier.retired();
        if (code === WasmExit.HALT)
        {
            return outcome(m, 'halt');
        }
        if (code === WasmExit.FAULT)
        {
            return outcome(m, `fault ${m.tier.exitValue()}`);
        }
        if (code === WasmExit.UNSUPPORTED)
        {
            state.syncIn();
            state.eip = m.view.getUint32(m.layout.eip, true);
            state.halted = false;
            try
            {
                left -= interpret(state, 1);
            }
            catch (e){
                const ended = ending(e);
                state.eip = /** @type {{ eip: number }} */ (e).eip;
                state.syncOut();
                return outcome(m, ended);
            }
            state.syncOut();
            if (state.halted)
            {
                return outcome(m, 'halt');
            }
        }
        if (left <= 0)
        {
            return outcome(m, 'budget');
        }
        return null;
    };
}

test('generated integer programs leave what the JavaScript interpreter leaves', ()=>{
    const m = machine();
    // WASM_PROGRAMS and WASM_SEED run more, or others.
    const next = random(Number(process.env.WASM_SEED ?? 0xc0ffee));
    const count = Number(process.env.WASM_PROGRAMS ?? 4000);
    let faulted = 0;
    for (let index = 0; index < count; index++)
    {
        /** @type {number[]} */
        const code = [];
        const length = 1 + next(12);
        for (let i = 0; i < length; i++)
        {
            code.push(...instruction(next));
        }
        code.push(0xf4);
        const seed = next(1 << 30);
        reset(m, code, random(seed));
        const expected = runJs(m);
        reset(m, code, random(seed));
        const actual = runWasm(m);
        faulted += expected.ended.startsWith('fault') ? 1 : 0;
        assert.deepEqual(actual, expected, `program ${index}: ${code.map(b=>b.toString(16)
            .padStart(2, '0')).join(' ')}`);
    }
    assert.ok(faulted < count / 2, `${faulted} of ${count} faulted: the programs mostly run`);
});

test('two executors\' tiers over one memory, run by turns, each leave what the JavaScript '
    + 'interpreter leaves', ()=>{
    const pair = executors();
    const next = random(0xe8ec);
    for (let index = 0; index < 1500; index++)
    {
        const programs = pair.map(()=>{
            /** @type {number[]} */
            const code = [];
            const length = 1 + next(12);
            for (let i = 0; i < length; i++)
            {
                code.push(...instruction(next));
            }
            return { code: [...code, 0xf4], seed: next(1 << 30) };
        });
        /** @param {boolean} clear */
        const place = clear=>pair.forEach((m, i)=>reset(m, programs[i].code,
            random(programs[i].seed), { clear: clear && i === 0 }));
        place(true);
        // Each alone, the JavaScript interpreter's; then the tiers a few instructions at a turn.
        const expected = pair.map(m=>runJs(m));
        place(true);
        const steps = pair.map(m=>wasmSteps(m, 1 + next(4)));
        /** @type {(ReturnType<typeof outcome> | null)[]} */
        const actual = [null, null];
        while (actual.includes(null))
        {
            steps.forEach((step, i)=>{
                actual[i] ??= step();
            });
        }
        assert.deepEqual(actual, expected, `programs ${index}: ${programs.map(one=>one.code
            .map(b=>b.toString(16).padStart(2, '0')).join(' ')).join(' | ')}`);
    }
});

test('the string instructions repeat, compare and stop as the JavaScript interpreter does', ()=>{
    const m = machine();
    const next = random(7);
    const forms = [
        [0xf3, 0xa4], [0xf3, 0xa5], [0xf3, 0x66, 0xa5], [0xa4], [0xf3, 0xaa], [0xf3, 0xab],
        [0xac], [0xf3, 0xad], [0xf3, 0xa6], [0xf2, 0xa6], [0xf3, 0xa7], [0xf2, 0xae],
        [0xf3, 0xaf], [0xa6], [0xae],
    ];
    for (const form of forms)
    {
        for (const direction of [0xfc, 0xfd])
        {
            // esi, edi into the data, a count, al/eax a byte of it.
            const code = [0xbe, ...u32(DATA + 32), 0xbf, ...u32(DATA + 64), 0xb9, ...u32(next(9)),
                0xb8, ...u32(next(4)), direction, ...form, 0xf4];
            const seed = next(1 << 30);
            reset(m, code, random(seed));
            const expected = runJs(m);
            reset(m, code, random(seed));
            assert.deepEqual(runWasm(m), expected, form.map(b=>b.toString(16)).join(' '));
        }
    }
});

test('the module is instantiated at the tier\'s first run, not when the tier is made', ()=>{
    const m = machine();
    // Its data and stack live in the page below RAM, past the state block, or in the area past
    // the counts: a tier made and never run has written nothing there.
    const own = [m.bytes.subarray(512, m.layout.ramBase), m.bytes.subarray(
        m.area + INSTRUCTION_READER_AT, m.area + WASM_INTERPRETER_AREA)];
    const touched = ()=>own.some(bytes=>bytes.some(byte=>byte !== 0));
    assert.ok(!touched(), 'nothing of the module yet');
    assert.equal(m.tier.retired(), 0);
    reset(m, [0x40, 0xf4], random(10));
    assert.equal(m.tier.run(100), WasmExit.HALT);
    assert.equal(m.tier.retired(), 2);
    assert.ok(touched(), 'the module\'s data, once it has run');
});

test('an instruction the tier does not run is left at eip, unexecuted', ()=>{
    const m = machine();
    // inc eax; cli; hlt
    reset(m, [0x40, 0xfa, 0xf4], random(1));
    m.view.setUint32(m.layout.regs, 5, true);
    assert.equal(m.tier.run(100), WasmExit.UNSUPPORTED);
    assert.equal(m.tier.retired(), 1);
    assert.equal(m.view.getUint32(m.layout.eip, true), CODE + 1);
    assert.equal(m.view.getUint32(m.layout.regs, true), 6);
});

test('a fault leaves before the instruction\'s effect, eip at it', ()=>{
    const m = machine();
    // mov eax, 0x7fff0000; push eax; mov [eax], ecx; hlt -- past RAM, so inaccessible.
    reset(m, [0xb8, ...u32(0x7fff0000), 0x50, 0x89, 0x08, 0xf4], random(2));
    const esp = m.view.getUint32(m.layout.regs + 16, true);
    assert.equal(m.tier.run(100), WasmExit.FAULT);
    assert.equal(m.tier.exitValue(), 13);
    assert.equal(m.tier.retired(), 2);
    assert.equal(m.view.getUint32(m.layout.eip, true), CODE + 6);
    assert.equal(m.view.getUint32(m.layout.regs + 16, true), esp - 4);
    // A divide by zero: #DE at the div.
    reset(m, [0x31, 0xc9, 0xf7, 0xf1, 0xf4], random(3));
    assert.equal(m.tier.run(100), WasmExit.FAULT);
    assert.equal(m.tier.exitValue(), 0);
    assert.equal(m.view.getUint32(m.layout.eip, true), CODE + 2);
});

test('a store into translated code leaves after it, naming where it landed', ()=>{
    const m = machine();
    // mov [ebx+8], eax; mov [ebx+0x40], eax; hlt -- the page's code is at 0x40..0x5f.
    reset(m, [0x89, 0x43, 0x08, 0x89, 0x43, 0x40, 0xf4], random(4));
    m.table.markCode(DATA + 0x40, 0x20);
    assert.equal(m.tier.run(100), WasmExit.CODE_WRITE, 'the store beside the code is not one');
    assert.equal(m.tier.retired(), 2);
    assert.equal(m.tier.exitValue(), DATA + 0x40);
    assert.equal(m.tier.exitSize(), 4);
    assert.equal(m.view.getUint32(m.layout.eip, true), CODE + 6, 'past the store');
});

test('a jump\'s target is counted, noted hot at the threshold and each power of two', ()=>{
    const m = machine();
    // mov ecx, 40; L: dec ecx; jnz L; hlt
    reset(m, [0xb9, 40, 0, 0, 0, 0x49, 0x75, 0xfd, 0xf4], random(5));
    /** @type {number[]} */
    const noted = [];
    for (;;)
    {
        const code = m.tier.run(1000);
        if (code === WasmExit.HOT)
        {
            assert.equal(m.view.getUint32(m.layout.eip, true), CODE + 5);
            noted.push(m.tier.exitValue());
            continue;
        }
        assert.equal(code, WasmExit.HALT);
        break;
    }
    assert.deepEqual(noted, [2, 4, 8, 16, 32]);
    assert.equal(m.tier.hotCounts[((CODE + 5) >>> 2) & (HOT_SLOTS - 1)], 39);
    const ring = m.tier.starts;
    assert.equal(ring[(m.tier.startIndex() - 1) & 255], CODE + 5, 'the ring has the last start');
});

test('a jump to a start the entry hash holds leaves for the host to enter', ()=>{
    const m = machine();
    // jmp +2; nop; nop; hlt -- the target (CODE + 4) has an entry.
    reset(m, [0xeb, 0x02, 0x90, 0x90, 0xf4], random(6));
    const target = CODE + 4;
    const shift = m.layout.hashShift ?? 16;
    const slot = slotOf(target, shift);
    m.view.setUint32(m.layout.tables + Tables.HASH + slot * Tables.HASH_SLOT, target, true);
    assert.equal(m.tier.run(100), WasmExit.ENTRY);
    assert.equal(m.view.getUint32(m.layout.eip, true), target);
    assert.equal(m.tier.retired(), 1);
});

test('the interpreter finds an entry wherever a search of the hash may have put it', ()=>{
    const m = machine();
    const shift = m.layout.hashShift ?? 16, mask = 2 ** (32 - shift) - 1;
    const hash = m.layout.tables + Tables.HASH;
    const next = random(41);
    for (let k = 0; k < 200; k++)
    {
        // jmp +n at a place of its own, whose target has an entry behind others.
        const at = CODE + next(0x3000), target = at + 2 + next(60);
        const behind = next(HASH_NEAR + 6);
        reset(m, [0xf4], random(6));
        m.tier.hotCounts.fill(0);
        m.bytes.set([0xeb, target - at - 2], m.layout.ramBase + at);
        m.view.setUint32(m.layout.eip, at, true);
        const filled = [];
        for (let slot = slotOf(target, shift), looks = 1; ; slot = nextSlot(slot, looks++, mask))
        {
            m.view.setUint32(hash + slot * Tables.HASH_SLOT, looks > behind ? target : 1, true);
            filled.push(slot);
            if (looks > behind)
            {
                break;
            }
        }
        assert.equal(m.tier.run(100), WasmExit.ENTRY, `behind ${behind}`);
        assert.equal(m.view.getUint32(m.layout.eip, true), target);
        filled.forEach(slot=>m.view.setUint32(hash + slot * Tables.HASH_SLOT, 0, true));
    }
});

test('the trap port leaves after the write with the value, another port is written in place', ()=>{
    const m = machine();
    /** @type {number[][]} */
    const written = [];
    const tier = createWasmInterpreter({ memory: m.memory, layout: m.layout, area: m.area,
        statics: WASM_INTERPRETER_STATICS_AT, hotThreshold: 2, trapPort: TRAP_PORT,
        parkBase: 0x100000, ports: { read: ()=>7,
            write: (port, size, value)=>void written.push([port, size, value]) } });
    assert.ok(tier);
    // mov eax, 42; mov dx, 0xb077; out dx, eax; out 0x80, al; hlt
    reset(m, [0xb8, 42, 0, 0, 0, 0x66, 0xba, 0x77, 0xb0, 0xef, 0xe6, 0x80, 0xf4], random(8));
    assert.equal(tier.run(100), WasmExit.TRAP);
    assert.equal(tier.exitValue(), 42);
    assert.equal(m.view.getUint32(m.layout.eip, true), CODE + 10);
    assert.equal(tier.run(100), WasmExit.HALT);
    assert.deepEqual(written, [[0x80, 1, 42]]);
});

test('a flag record a region left is folded before the tier reads the flags', ()=>{
    const m = machine();
    // setc al; hlt
    reset(m, [0x0f, 0x92, 0xc0, 0xf4], random(9));
    m.view.setUint32(m.layout.eflags, 2, true);
    // The record a region leaves of a 32-bit 1 - 2: borrow, so CF.
    const record = m.layout.flagRecord ?? -1;
    assert.ok(record >= 0);
    [kindOf(Kind.SUB, 4), 0xffffffff, 1, 2, 0].forEach((word, i)=>{
        m.view.setUint32(record + i * 4, word, true);
    });
    assert.equal(m.tier.run(100), WasmExit.HALT);
    assert.equal(m.view.getUint32(m.layout.regs, true) & 0xff, 1, 'CF of 1 - 2');
    assert.equal(m.view.getUint32(record, true), 0, 'the record is folded into the word');
});

test('the entry translated code calls counts its target, runs and adds to the counter', ()=>{
    const m = machine();
    // jmp +2; nop; nop; mov eax, 3; hlt -- the target (CODE + 4) has an entry, so a run
    // from the start stops there, the jump retired.
    reset(m, [0xeb, 0x02, 0x90, 0x90, 0xb8, 3, 0, 0, 0, 0xf4], random(9));
    const target = CODE + 4;
    const slot = slotOf(target, m.layout.hashShift ?? 16);
    m.view.setUint32(m.layout.tables + Tables.HASH + slot * Tables.HASH_SLOT, target, true);
    const enter = m.tier.entry();
    m.view.setUint32(m.layout.counter, 100, true);
    // The start is a jump's target: counted once, cold at a threshold of two.
    assert.equal(enter(1000), WasmExit.ENTRY | 1 << 8);
    assert.equal(m.view.getUint32(m.layout.eip, true), target);
    assert.equal(m.view.getUint32(m.layout.counter, true), 101, 'what it retired, counted');
    assert.equal(m.tier.entered(), 1);
    // Counted again at the same start, it is hot: back at once for the host to note.
    m.view.setUint32(m.layout.eip, CODE, true);
    assert.equal(enter(1000), WasmExit.HOT);
    assert.equal(m.tier.exitValue(), 2);
    assert.equal(m.view.getUint32(m.layout.eip, true), CODE, 'nothing ran');
    assert.equal(m.view.getUint32(m.layout.counter, true), 101);
    // From the entry's start on, which the jump counted once: hot at the second count,
    // then run to the halt.
    m.view.setUint32(m.layout.eip, target, true);
    assert.equal(enter(1000), WasmExit.HOT);
    assert.equal(enter(1000), WasmExit.HALT | 2 << 8);
    assert.equal(m.tier.entered(), 3);
    assert.equal(m.view.getUint32(m.layout.counter, true), 103);
});

test('a jump to address 0 finds no entry in the hash\'s empty slots', ()=>{
    const m = machine();
    // xor eax, eax; jmp eax -- a call through a null pointer's jump. An empty slot's key is
    // 0, which a probe for 0 must not take for an entry.
    reset(m, [0x31, 0xc0, 0xff, 0xe0], random(10));
    assert.equal(m.tier.run(2), WasmExit.BUDGET);
    assert.equal(m.view.getUint32(m.layout.eip, true), 0);
    assert.equal(m.tier.retired(), 2);
});

test('a miss on a page with a block closed in a translated loop is left to the host', ()=>{
    const m = machine();
    // inc eax; hlt
    reset(m, [0x40, 0xf4], random(11));
    const page = CODE >>> 12;
    m.table.set(page, PageFlag.CLOSED);
    const enter = m.tier.entry();
    // No tier, as far as the transfer is concerned: it leaves untranslated, and the
    // runtime counts the miss toward the region's copies.
    assert.equal(enter(1000), 0);
    assert.equal(m.view.getUint32(m.layout.eip, true), CODE);
    assert.equal(m.tier.hotCounts[(CODE >>> 2) & (HOT_SLOTS - 1)], 0, 'nor counted here');
    m.table.clear(page, PageFlag.CLOSED);
    assert.equal(enter(1000), WasmExit.HALT | 2 << 8);
});

test('a warm interpreter shares the exact executable build without decoding it again',
    async t=>{
        const m = machine();
        m.tier.entry();
        const seed = m.tier.compiled?.();
        assert.ok(seed);
        // A separate opening models a worker with an empty module cache.
        const url = new URL('./interp-wasm.js?other-opening', import.meta.url);
        const other = await import(url.href);
        const open = ()=>other.createWasmInterpreter({ memory: m.memory, layout: m.layout,
            statics: WASM_INTERPRETER_STATICS_AT, area: m.area, hotThreshold: 2,
            trapPort: TRAP_PORT, parkBase: 0x100000 });
        await other.loadInterpreter({ bits: 64 });
        assert.throws(open, /the interpreter's build '32' is not loaded/);
        await other.loadInterpreter({ bits: 32 });
        const peer = open();
        assert.equal(peer.compiled(), null);
        assert.equal(peer.reuse({ ...seed, source: 'other source' }), false);
        assert.equal(peer.reuse({ ...seed, key: seed.key + 's' }), false);
        assert.equal(peer.compiled(), null);
        const handed = structuredClone(seed);
        assert.ok(peer.reuse(handed));
        assert.equal(peer.reuse(handed), false);
        t.mock.method(globalThis, 'atob', ()=>assert.fail('the peer decoded the interpreter'));
        peer.entry();
        assert.equal(peer.compiled().module, handed.module);
    });

test('a build a peer hands over compiled is not loaded', async()=>{
    const m = machine();
    // Before it ever ran: compiled to be handed over.
    const seed = structuredClone(/** @type {any} */ (m.tier).compiled(true));
    const url = new URL('./interp-wasm.js?handed', import.meta.url);
    const other = await import(url.href);
    await other.loadInterpreter({ bits: 32 }, seed);
    const open = ()=>other.createWasmInterpreter({ memory: m.memory, layout: m.layout,
        statics: WASM_INTERPRETER_STATICS_AT, area: m.area, hotThreshold: 2,
        trapPort: TRAP_PORT, parkBase: 0x100000 });
    assert.throws(()=>open().entry(), /handed over compiled and never taken/);
    const peer = open();
    assert.ok(peer.reuse(seed));
    peer.entry();
    assert.equal(peer.compiled().module, seed.module);
    // Another width's is no use here: this thread's own is loaded.
    const third = await import(new URL('./interp-wasm.js?refused', import.meta.url).href);
    await third.loadInterpreter({ bits: 64 }, seed);
    assert.throws(()=>third.createWasmInterpreter({ memory: m.memory, layout: m.layout,
        statics: WASM_INTERPRETER_STATICS_AT, area: m.area, hotThreshold: 2,
        trapPort: TRAP_PORT, parkBase: 0x100000 }), /build '32' is not loaded/);
});

/**
 * The lines of the source that read the instruction's bytes past an access to memory, within one
 * case or function.
 * @param {string} source
 */
function lateReads(source){
    const access = /\b(LOAD_\w+|STORE_\w+|X_READ|X_WRITE|READ\w*|WRITE\w*|guest\w+|setGuest\w+)\(/;
    let accessed = false;
    return source.replace(/\/\*[\s\S]*?\*\//g, all=>all.replace(/[^\n]/g, ' ')).split('\n')
        .filter(line=>{
            // The cases of an opcode, and those of the two-byte map within one.
            accessed &&= !/^( {0,12}(case|default)\b|static |#define |\})/.test(line);
            const read = line.search(/\bp\[/);
            const at = line.search(access);
            const late = read >= 0 && (accessed || at >= 0 && at < read);
            accessed ||= at >= 0;
            return late;
        });
}

test('an instruction\'s bytes are all read before its first access to memory', ()=>{
    // An access may bring its page back while the code's own is put out: no run of one thread
    // shows it, the check before each access taking a page away for closed.
    assert.equal(lateReads('case 1:\n    LOAD_W(b, 16);\n    imm = p[len];').length, 1);
    assert.deepEqual(lateReads('case 1:\n    LOAD_W(b, 16);\ncase 2:\n    imm = p[len];'), []);
    const source = readFileSync(new URL('./interp-wasm.c', import.meta.url), 'utf8');
    assert.deepEqual(lateReads(source), []);
});
