/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The frame table's gate (`roadmap/mmu.md`): seeded loops of memory accesses
 * off esi and edi around 64 KiB boundaries - reads, read-modify-writes, byte
 * and word stores, a push from memory and a pop into it, a short `rep movsd`,
 * calls whose caller or callee pops the argument - run with every frame where its
 * address is and again with the frames in a seeded order. The program cannot tell:
 * the registers and every byte it wrote, read back through the machine, are the same.
 * Translated code's group deltas, its lookups, the bulk paths and the interpreters are
 * all on the way.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WASM_INTERPRETER_AREA, WASM_INTERPRETER_STATICS_AT, WasmExit, createWasmInterpreter }
    from '../interp-wasm.js';
import { ModuleBuilder } from '../wasm/encoder.js';
import { features } from '../wasm/features.js';
import { formRegion } from '../region.js';
import { MODE_64 } from '../decode/decoder.js';
import { emitRegion, enterRegion, Exit, finishModule, mathImports, prepareModule }
    from './region.js';
import { createTestMachine } from '../testing/machine.js';
import { FIXED_FRAME_MISS, HELD, STACK_FRAME_MISS, registerValues, stackWindow } from './memory.js';
import { closeTables, f64Table, openTables } from './workspace.js';
import { buildHelpersModule } from './helpers.js';
import { BlockMemory } from '../interp.js';
import { Tables, mmuAt, nullFrameOf, ownLayout, pagesFor, pageFlagsAt, tablesSize,
    writeStackBounds } from '../runtime/layout.js';
import { PageFlag } from '../runtime/pages.js';
import { FRAME_CHECK, FRAME_CLOSED, FRAME_OUT, FRAME_SEAM, FRAME_TRIMMED, mapFrame, markSeams }
    from '@bottlify/cellar';
import { createMachine } from '../machine.js';
import { placeFrames, scrambleFrames, scrambleFramesMoving, writePlaced }
    from '../testing/frames.js';

const CODE = 0x401000;
const STACK = 0xf00000;
/** Where the pointers start: about a frame end, so a turn window crosses it, and inside frames. */
const AREAS = [0x2ffc0, 0x7ffe0, 0xa0010, 0x13ff00, 0x38000, 0x88040, 0xa7ff0, 0x148100];
const SPAN = 0x200;
/** The thread's stack run each side of its start: past the short proof's slack both ways. */
const STACK_RUN = 0x30000;
/** The functions the programs call: one its caller pops the argument of, one that pops it. */
const CDECL = CODE + 0x800;
const STDCALL = CODE + 0x810;
/** A stack a program sets up itself, ordinary memory at a frame's start. */
const OTHER_STACK = 0x50002;
const REGISTERS = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi'];
/** The pointers each turn loads (`pointers`): their values the planner cannot see into, so
 * the turn's accesses are groups checked each turn, not a stream hoisted out of the loop. */
const POINTERS = 0x60000;

/** @param {number} value */
const le = value=>[value & 0xff, value >> 8 & 0xff, value >> 16 & 0xff, value >>> 24];

/** @param {number} seed */
function random(seed){
    let state = seed >>> 0;
    return (/** @type {number} */ n)=>{
        state = (Math.imul(state, 1103515245) + 12345) >>> 0;
        return (state >>> 8) % n;
    };
}

/**
 * A program of `turns` turns, each a few accesses off esi and edi - in half of
 * the programs the two loaded each turn from a table (`POINTERS`), else moved
 * by a stride - and the table.
 *
 * @param {number} seed
 */
function generate(seed){
    const pick = random(seed);
    const from = AREAS[pick(AREAS.length)];
    const to = AREAS[pick(AREAS.length)] + 0x40;
    const turns = 150 + pick(250);
    const loaded = seed % 2 === 0;
    const table = Array.from({ length: turns + 1 }, ()=>[
        AREAS[pick(AREAS.length)] + pick(0xc0) - 0x60,
        AREAS[pick(AREAS.length)] + pick(0xc0) - 0x60]);
    const stride = [4, -4, 8, 2][pick(4)] & 0xff;
    /** @param {number} rm 6 esi, 7 edi @param {number} reg */
    const at = (rm, reg)=>[0x80 | reg << 3 | rm, ...le((pick(0x80) - 0x40) | 0)];
    const forms = [
        ()=>[0x8b, ...at(6, 0)], // mov eax, [esi + d]
        ()=>[0x89, ...at(6, 3)], // mov [esi + d], ebx
        ()=>[0x01, ...at(7, 0)], // add [edi + d], eax
        ()=>[0x33, ...at(6, 3)], // xor ebx, [esi + d]
        ()=>[0x0f, 0xb7, ...at(7, 0)], // movzx eax, word [edi + d]
        ()=>[0x88, ...at(7, 0)], // mov [edi + d], al
        ()=>[0x66, 0x89, ...at(6, 3)], // mov [esi + d], bx
        ()=>[0xff, ...at(6, 6), 0x8f, ...at(7, 0)], // push dword [esi + d]; pop dword [edi + d]
        ()=>[0x01, 0xd8], // add eax, ebx
        ()=>[0xc1, 0xc3, 0x05], // rol ebx, 5
        // push ebp; mov ebp, esp; push eax; mov eax, [ebp - 4]; mov esp, ebp; pop ebp
        ()=>[0x55, 0x89, 0xe5, 0x50, 0x8b, 0x45, 0xfc, 0x89, 0xec, 0x5d],
        // mov ecx, esp; mov esp, OTHER: a stack of its own, as a fiber's, outside the
        // stack's run, across a frame's end; push ebx; mov esp, ecx; and what the push
        // wrote read back by its address: mov eax, [OTHER - 4]
        ()=>[0x89, 0xe1, 0xbc, ...le(OTHER_STACK), 0x53, 0x89, 0xcc, 0xa1,
            ...le(OTHER_STACK - 4)],
        // test bl, 1; jz past; push ebx; call CDECL; add esp, 4; past: mov eax, [esp]:
        // a join of a way through a call and one past it, each its own proof of esp
        (/** @type {number} */ place)=>[0xf6, 0xc3, 0x01, 0x74, 0x09, 0x53, 0xe8,
            ...le(CDECL - (CODE + place + 11)), 0x83, 0xc4, 0x04, 0x8b, 0x04, 0x24],
        // push ebx; call STDCALL, which pops it; mov eax, [esp]
        (/** @type {number} */ place)=>[0x53, 0xe8, ...le(STDCALL - (CODE + place + 6)),
            0x8b, 0x04, 0x24],
    ];
    // mov esi, from; mov edi, to; mov edx, turns; mov eax, ..; mov ebx, ..
    const code = [0xbe, ...le(from), 0xbf, ...le(to), 0xba, ...le(turns),
        0xb8, ...le(0x12345678), 0xbb, ...le(0x9abcdef0)];
    const loop = code.length;
    if (loaded)
    {
        // mov esi, [edx * 8 + POINTERS]; mov edi, [edx * 8 + POINTERS + 4]
        code.push(0x8b, 0x34, 0xd5, ...le(POINTERS), 0x8b, 0x3c, 0xd5, ...le(POINTERS + 4));
    }
    for (let k = 2 + pick(8); k > 0; k--)
    {
        // Keep the original seed range reproducible, extend it with the two calls.
        code.push(...forms[pick(seed <= 200 ? forms.length - 2 : forms.length)](code.length));
    }
    if (pick(3) === 0)
    {
        // push esi; push edi; mov ecx, n; cld; rep movsd; pop edi; pop esi
        code.push(0x56, 0x57, 0xb9, ...le(1 + pick(12)), 0xfc, 0xf3, 0xa5, 0x5f, 0x5e);
    }
    // add esi, stride; add edi, stride; dec edx; jnz loop; hlt
    code.push(0x83, 0xc6, stride, 0x83, 0xc7, stride, 0x4a);
    code.push(0x0f, 0x85, ...le(loop - (code.length + 6)), 0xf4);
    // CDECL: mov eax, [esp+4]; xor eax, 0x55; ret. STDCALL: add eax, [esp+4]; ret 4.
    code.push(...new Array(CDECL - CODE - code.length).fill(0xf4),
        0x8b, 0x44, 0x24, 0x04, 0x35, 0x55, 0, 0, 0, 0xc3,
        ...new Array(STDCALL - CDECL - 10).fill(0xf4), 0x03, 0x44, 0x24, 0x04, 0xc2, 0x04, 0);
    return { code, table: table.flatMap(([a, b])=>[...le(a), ...le(b)]) };
}

/**
 * The program's run on a machine whose frames the table puts in `order`'s
 * seeded order, or where they are: its registers and the bytes about the areas.
 *
 * @param {{ code: number[], table: number[] }} program @param {number | null} order
 */
async function run({ code, table }, order, config = { hotThreshold: 2 }, midway = 0){
    const m = createMachine({ ramSize: 16 << 20, config });
    try
    {
        if (order !== null && midway === 0)
        {
            // The stack is one reservation: one run of frames.
            scrambleFrames(m.memory, m.layout, order, [[STACK - STACK_RUN, STACK + STACK_RUN]]);
            m.runtime.framesWritten?.();
        }
        m.load(CODE, code);
        m.load(POINTERS, table);
        for (const area of AREAS)
        {
            m.load(area - SPAN, Array.from({ length: 3 * SPAN }, (_, i)=>(area + i) * 7 & 0xff));
        }
        m.setReg('esp', STACK);
        // The thread's stack run (decisions B13), as the scrambled table keeps it.
        writeStackBounds(new DataView(m.memory.buffer), m.layout, STACK - STACK_RUN,
            STACK + STACK_RUN);
        m.setReg('eip', CODE);
        let translated = 0;
        /** Whether it ran flat before its frames moved: null where they never did. */
        let flatBefore = null;
        /** @type {Awaited<ReturnType<typeof m.run>> | null} */
        let ended = null;
        if (order !== null && midway > 0)
        {
            // Run on the identity table, then every frame moved, its bytes with it; a
            // program that ended before it is done.
            const first = await m.run({ maxInstructions: midway });
            if (first.reason === 'limit')
            {
                translated += first.translated;
                flatBefore = m.runtime.diagnostics().framesMapped === false;
                scrambleFramesMoving(m.memory, m.layout, order, [[STACK - STACK_RUN,
                    STACK + STACK_RUN]]);
                m.runtime.framesWritten?.();
            }
            else
            {
                ended = first;
            }
        }
        const stop = ended ?? await m.run({ maxInstructions: 2_000_000 });
        translated += stop.translated;
        return {
            stop: stop.reason,
            translated,
            flatBefore,
            registers: REGISTERS.map(name=>m.reg(name) >>> 0),
            memory: AREAS.map(area=>[...m.read(area - SPAN, 3 * SPAN)]),
        };
    }
    finally
    {
        m.dispose();
    }
}

test('a program cannot tell where the table put its frames, translated or interpreted', async()=>{
    let translated = 0;
    for (let seed = 1; seed <= 240; seed++)
    {
        const code = generate(seed);
        const where = await run(code, null);
        const elsewhere = await run(code, seed * 7919);
        assert.equal(elsewhere.stop, where.stop, `seed ${seed}: how it ended`);
        assert.deepEqual(elsewhere.registers, where.registers, `seed ${seed}: registers`);
        for (let k = 0; k < AREAS.length; k++)
        {
            assert.deepEqual(elsewhere.memory[k], where.memory[k],
                `seed ${seed}: the bytes about 0x${AREAS[k].toString(16)}`);
        }
        translated += elsewhere.translated;
    }
    assert.ok(translated > 0, 'translated code ran');
});


test('a program cannot tell its frames were moved half way, run flat before and framed after',
    async()=>{
        let translated = 0;
        let moving = 0;
        let flat = 0;
        for (let seed = 1; seed <= 100; seed++)
        {
            const code = generate(seed);
            const where = await run(code, null);
            const moved = await run(code, seed * 7919, undefined, 1500);
            assert.equal(moved.stop, where.stop, `seed ${seed}: how it ended`);
            assert.deepEqual(moved.registers, where.registers, `seed ${seed}: registers`);
            for (let k = 0; k < AREAS.length; k++)
            {
                assert.deepEqual(moved.memory[k], where.memory[k],
                    `seed ${seed}: the bytes about 0x${AREAS[k].toString(16)}`);
            }
            translated += moved.translated;
            moving += moved.flatBefore === null ? 0 : 1;
            flat += moved.flatBefore === true ? 1 : 0;
        }
        assert.ok(translated > 0, 'translated code ran');
        assert.ok(moving > 50, `${moving} of 100 programs ran on past the move`);
        assert.equal(flat, moving, 'every run was flat until its frames moved');
    });


/** Compile a single test region and return its entry invocation.
 * @param {WebAssembly.Memory} memory @param {ReturnType<typeof ownLayout>} layout
 * @param {32 | 64} bits @param {number} pc @param {number} [frameFallback]
 * @param {() => number} [trap] @param {number} [at]  the block entered
 * @param {{ looseStacks?: boolean }} [options]  the module's own (`prepareModule`)
 */
function translatedRead(memory, layout, bits, pc, frameFallback = 0, trap, at = pc, options = {}){
    const bytes = new Uint8Array(memory.buffer);
    const view = new DataView(memory.buffer);
    const region = formRegion(a=>bytes[layout.ramBase + a], pc,
        bits === 64 ? { mode: MODE_64 } : {});
    const builder = new ModuleBuilder();
    const ctx = prepareModule(builder, layout, features(), {},
        { ...options, ...trap ? { trapPort: 0xb077 } : {} });
    const unit = emitRegion(ctx, region, { frameFallback });
    finishModule(ctx, [unit.functionIndex]);
    builder.exportFunction('region', unit.functionIndex);
    const helpers = new WebAssembly.Instance(new WebAssembly.Module(
        /** @type {Uint8Array<ArrayBuffer>} */ (buildHelpersModule(layout))),
    { env: { memory } }).exports;
    const compiled = new WebAssembly.Instance(new WebAssembly.Module(builder.toBytes()),
        { env: { memory, ...helpers, ...mathImports(), rdtsc: ()=>0, trap: trap ?? (()=>0) } });
    const label = new Map(unit.labels).get(at);
    assert.notEqual(label, undefined);
    return ()=>enterRegion(/** @type {Function} */ (compiled.exports.region),
        /** @type {number} */ (label), 10, view, layout);
}

/**
 * Every kind of access, `before` bytes of it in one frame and the rest in the next. A run at
 * once takes each frame's own entry (`takeFrames`), so a seam does not stop one of bytes.
 * @type {{ name: string, before: number, code: number[], stack?: 'push' | 'pop',
 *     bulk?: boolean }[]}
 */
const OVER_THE_END = [
    { name: 'a word read', before: 1, code: [0x0f, 0xb7, 0x01] },
    { name: 'a dword read', before: 2, code: [0x8b, 0x01] },
    { name: 'a dword write', before: 2, code: [0x89, 0x01] },
    { name: 'a read and write', before: 2, code: [0x01, 0x01] },
    { name: 'an x87 load', before: 4, code: [0xdd, 0x01] },
    { name: 'an x87 store', before: 4, code: [0xd9, 0xe8, 0xdd, 0x19] },
    { name: 'an x87 extended store', before: 4, code: [0xd9, 0xe8, 0xdb, 0x39] },
    { name: 'a vector read', before: 8, code: [0xf3, 0x0f, 0x6f, 0x01] },
    { name: 'a vector write', before: 8, code: [0xf3, 0x0f, 0x7f, 0x01] },
    { name: 'a rep movsb of 6', before: 2, code: [0xb9, 6, 0, 0, 0, 0xf3, 0xa4], bulk: true },
    { name: 'a rep movsb of 100', before: 50, code: [0xb9, 100, 0, 0, 0, 0xf3, 0xa4], bulk: true },
    { name: 'a rep stosd of 6', before: 6, code: [0xb9, 6, 0, 0, 0, 0xf3, 0xab] },
    { name: 'a push', before: 2, code: [0x50], stack: 'push' },
    { name: 'a pop', before: 2, code: [0x58], stack: 'pop' },
    { name: 'a call', before: 2, code: [0xe8, 0, 0, 0, 0], stack: 'push' },
];

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`an access over a frame's end is held at a seam alone, never for a closed page (${bits})`,
        ()=>{
            const word = bits === 64 ? 8 : 4;
            for (const { name, code, before, stack, bulk } of OVER_THE_END)
            {
                for (const entry of [FRAME_CHECK | FRAME_CLOSED, FRAME_SEAM,
                    FRAME_CHECK | FRAME_CLOSED | FRAME_SEAM])
                {
                    const layout = ownLayout({ ramSize: 1 << 20, bits });
                    const memory = new WebAssembly.Memory({ initial: pagesFor(layout,
                        tablesSize(layout)) });
                    const bytes = new Uint8Array(memory.buffer);
                    const view = new DataView(memory.buffer);
                    const pc = 0x10000;
                    const at = 0x40000 - before;
                    // mov ecx, at; mov esi, 20000h; mov edi, at; the access; hlt
                    const setup = [0xb9, ...le(at), 0xbe, ...le(0x20000), 0xbf, ...le(at)];
                    bytes.set([...setup, ...code, 0xf4], layout.ramBase + pc);
                    view.setUint32(layout.eip, pc, true);
                    view.setUint32(layout.regs + 4 * word, stack === 'push' ? at + word : at, true);
                    view.setUint16(layout.x87Control, 0x37f, true);
                    view.setUint8(layout.x87Empty, 0xff);
                    // A page closed elsewhere in the frame, and the frame after it as the
                    // entry says: next to it, or anywhere past a seam.
                    view.setUint32(mmuAt(layout) + 3 * 4, entry, true);
                    bytes[pageFlagsAt(layout) + 0x30] = entry & FRAME_CHECK
                        ? PageFlag.INACCESSIBLE : 0;
                    const which = `${name}, entry ${entry}`;
                    // A stack here is no thread's own, whose run has one delta and no seam.
                    const exit = translatedRead(memory, layout, bits, pc, stack ? 1 : 0)();
                    const held = (entry & FRAME_SEAM) !== 0 && bulk !== true;
                    assert.equal(exit, held ? Exit.UNTRANSLATED | HELD << 8 : Exit.HALT, which);
                }
            }
        });

    test(`a read held at its frame's end hands over the flags the code after it reads (${bits})`,
        ()=>{
            for (const [left, below] of [[1, 1], [3, 0]])
            {
                const layout = ownLayout({ ramSize: 1 << 20, bits });
                const area = layout.tables + tablesSize(layout);
                const memory = new WebAssembly.Memory({ initial: pagesFor(layout,
                    tablesSize(layout) + WASM_INTERPRETER_AREA) });
                const bytes = new Uint8Array(memory.buffer);
                const view = new DataView(memory.buffer);
                const pc = 0x10000;
                // mov ecx, 3fffeh; mov eax, left; mov edx, 2; cmp eax, edx; mov eax, [ecx];
                // setb bl; hlt
                bytes.set([0xb9, ...le(0x3fffe), 0xb8, ...le(left), 0xba, ...le(2), 0x39, 0xd0,
                    0x8b, 0x01, 0x0f, 0x92, 0xc3, 0xf4], layout.ramBase + pc);
                view.setUint32(layout.eip, pc, true);
                view.setUint32(mmuAt(layout) + 3 * 4, FRAME_SEAM, true);
                bytes.set([0x11, 0x22, 0x33, 0x44], layout.ramBase + 0x3fffe);
                assert.equal(translatedRead(memory, layout, bits, pc)(),
                    Exit.UNTRANSLATED | HELD << 8);
                assert.equal(view.getUint32(layout.eip, true), pc + 17, 'at the read');
                // The interpreter makes the read and goes on.
                const tier = createWasmInterpreter({ memory, layout, area, hotThreshold: 2,
                    statics: layout.regs + WASM_INTERPRETER_STATICS_AT, parkBase: 0 });
                assert.ok(tier);
                assert.equal(tier.run(10), WasmExit.HALT);
                const reg = (/** @type {number} */ r)=>view.getUint32(
                    layout.regs + r * (bits === 64 ? 8 : 4), true);
                assert.deepEqual([reg(0), reg(3) & 0xff], [0x44332211, below]);
            }
        });

    test(`a JS read on a mixed frame uses its untagged delta (${bits})`, ()=>{
        const layout = ownLayout({ ramSize: 1 << 20, bits });
        const memory = new WebAssembly.Memory({ initial: pagesFor(layout, tablesSize(layout)) });
        const view = new DataView(memory.buffer);
        const address = 0x30004;
        view.setUint32(mmuAt(layout) + (address >>> Tables.MMU_SHIFT) * 4,
            0x10000 | FRAME_CHECK | FRAME_CLOSED, true);
        view.setUint8(pageFlagsAt(layout) + (address >>> 12) + 1, PageFlag.INACCESSIBLE);
        view.setUint8(layout.ramBase + 0x40004, 0x78);
        view.setUint8(layout.ramBase + 0x40005, 0x56);
        const guest = new BlockMemory(memory, layout, null, { faultEip: CODE });
        assert.equal(guest.read(address, 1), 0x78);
    });

    for (const executor of ['wasm interpreter', 'translated code'])
    {
        test(`${executor} reads a tagged mixed frame at its physical byte (${bits})`, ()=>{
            const layout = ownLayout({ ramSize: 1 << 20, bits });
            const area = layout.tables + tablesSize(layout);
            const memory = new WebAssembly.Memory({ initial: pagesFor(layout,
                tablesSize(layout) + WASM_INTERPRETER_AREA) });
            const bytes = new Uint8Array(memory.buffer);
            const view = new DataView(memory.buffer);
            const pc = 0x10000;
            const address = 0x30004;
            // mov ebx, address; movzx eax, byte [ebx]; hlt
            bytes.set([0xbb, ...le(address), 0x0f, 0xb6, 0x03, 0xf4], layout.ramBase + pc);
            view.setUint32(layout.eip, pc, true);
            view.setUint32(mmuAt(layout) + (address >>> Tables.MMU_SHIFT) * 4,
                0x10000 | FRAME_CHECK | FRAME_CLOSED, true);
            bytes[pageFlagsAt(layout) + (address >>> 12) + 1] = PageFlag.INACCESSIBLE;
            bytes.set([0x78, 0x56], layout.ramBase + 0x40004);
            if (executor === 'wasm interpreter')
            {
                const tier = createWasmInterpreter({ memory, layout, area, hotThreshold: 2,
                    statics: layout.regs + WASM_INTERPRETER_STATICS_AT, parkBase: 0 });
                assert.ok(tier);
                assert.equal(tier.run(10), WasmExit.HALT);
            }
            else
            {
                const enter = translatedRead(memory, layout, bits, pc);
                const result = enter();
                assert.equal(result & 0xff, Exit.HALT);
                assert.equal(view.getUint32(layout.regs, true), 0x78);
                bytes[pageFlagsAt(layout) + (address >>> 12)] = PageFlag.INACCESSIBLE;
                view.setUint32(layout.eip, pc, true);
                view.setUint32(layout.regs, 0x1234, true);
                const fault = enter();
                assert.equal(fault & 0xff, Exit.FAULT);
                assert.equal(view.getUint32(layout.eip, true), pc + 5);
                assert.equal(view.getUint32(layout.regs, true), 0x1234);
                return;
            }
            assert.equal(view.getUint32(layout.regs, true), 0x78);
        });
    }

    // A frame paged out (Cellar's FRAME_OUT, at the null frame) or trimmed (FRAME_TRIMMED,
    // where it lies) is read on no tier: every one leaves for the host, which faults it in.
    for (const [reason, bit] of /** @type {const} */ ([['paged out', FRAME_OUT],
        ['trimmed', FRAME_TRIMMED]]))
    {
        for (const executor of ['JS interpreter', 'wasm interpreter', 'translated code'])
        {
            test(`${executor} reads no frame ${reason}: the host faults it in (${bits})`, ()=>{
                const layout = ownLayout({ ramSize: 1 << 20, bits });
                const area = layout.tables + tablesSize(layout);
                const memory = new WebAssembly.Memory({ initial: pagesFor(layout,
                    tablesSize(layout) + WASM_INTERPRETER_AREA) });
                const bytes = new Uint8Array(memory.buffer);
                const view = new DataView(memory.buffer);
                const table = new Uint32Array(memory.buffer, mmuAt(layout), Tables.MMU_SIZE / 4);
                const pc = 0x10000;
                const address = 0x30004;
                // mov ebx, address; movzx eax, byte [ebx]; hlt
                bytes.set([0xbb, ...le(address), 0x0f, 0xb6, 0x03, 0xf4], layout.ramBase + pc);
                view.setUint32(layout.eip, pc, true);
                view.setUint32(layout.regs, 0x1234, true);
                bytes[layout.ramBase + 0x40004] = 0x78;
                const nullFrame = nullFrameOf(layout);
                mapFrame(table, nullFrame, 3, bit === FRAME_OUT ? -1 : 0x40000, bit);
                if (executor === 'JS interpreter')
                {
                    /** @type {number[]} */
                    const asked = [];
                    const owner = { faultEip: CODE, frameAway: (/** @type {number} */ frame)=>{
                        asked.push(frame);
                        mapFrame(table, nullFrame, frame, 0x40000);
                        return true;
                    } };
                    const guest = new BlockMemory(memory, layout, null, owner);
                    assert.equal(guest.read(address, 1), 0x78, 'read where it was faulted in');
                    assert.deepEqual(asked, [3]);
                    mapFrame(table, nullFrame, 3, bit === FRAME_OUT ? -1 : 0x40000, bit);
                    owner.frameAway = ()=>false;
                    assert.throws(()=>guest.read(address, 1), { vector: 13, address },
                        'one the host does not fault in faults the access');
                    return;
                }
                if (executor === 'wasm interpreter')
                {
                    const tier = createWasmInterpreter({ memory, layout, area, hotThreshold: 2,
                        statics: layout.regs + WASM_INTERPRETER_STATICS_AT, parkBase: 0 });
                    assert.ok(tier);
                    assert.notEqual(tier.run(10), WasmExit.HALT);
                }
                else
                {
                    const exit = translatedRead(memory, layout, bits, pc)();
                    assert.equal(exit & 0xff, Exit.FAULT);
                    assert.equal(view.getUint32(layout.eip, true), pc + 5, 'at the read');
                }
                assert.equal(view.getUint32(layout.regs, true), 0x1234, 'nothing read');
            });
        }
    }

    test(`a read spanning two equal CHECK entries takes the exact path (${bits})`, ()=>{
        const layout = ownLayout({ ramSize: 1 << 20, bits });
        const memory = new WebAssembly.Memory({ initial: pagesFor(layout, tablesSize(layout)) });
        const pc = 0x10000;
        const bytes = new Uint8Array(memory.buffer);
        const view = new DataView(memory.buffer);
        const address = 0x3ffff;
        bytes.set([0xbb, ...le(address), 0x0f, 0xb7, 0x03, 0xf4], layout.ramBase + pc);
        for (const frame of [3, 4])
        {
            view.setUint32(mmuAt(layout) + frame * 4, FRAME_CHECK | FRAME_CLOSED, true);
        }
        // Their seams, as whoever writes the table marks them.
        markSeams(new Uint32Array(memory.buffer, mmuAt(layout), Tables.MMU_SIZE / 4), 2, 4);
        view.setUint32(layout.eip, pc, true);
        const result = translatedRead(memory, layout, bits, pc)();
        assert.equal(result & 0xff, Exit.UNTRANSLATED);
        assert.equal(view.getUint32(layout.eip, true), pc + 5);
    });

    test(`balanced pushes at a frame boundary use the fiber's lower frame (${bits})`, ()=>{
        const layout = ownLayout({ ramSize: 1 << 20, bits });
        const memory = new WebAssembly.Memory({ initial: pagesFor(layout, tablesSize(layout)) });
        const pc = 0x10000;
        const bytes = new Uint8Array(memory.buffer);
        const view = new DataView(memory.buffer);
        const slot = bits / 8;
        const sp = 0x40000;
        bytes.set([0x51, 0x5b, 0xf4], layout.ramBase + pc);
        view.setUint32(mmuAt(layout) + 4 * 4, 0x20000, true);
        view.setUint32(layout.regs + slot, 0x12345678, true);
        view.setUint32(layout.regs + 4 * slot, sp, true);
        view.setUint32(layout.eip, pc, true);
        const miss = translatedRead(memory, layout, bits, pc)();
        assert.equal(miss & 0xff, Exit.UNTRANSLATED);
        assert.equal(miss >>> 8, STACK_FRAME_MISS);
        assert.equal(view.getUint32(layout.eip, true), pc);
        assert.equal(translatedRead(memory, layout, bits, pc, 1)() & 0xff, Exit.HALT);
        assert.equal(view.getUint32(layout.regs + 3 * slot, true), 0x12345678);
        assert.equal(view.getUint32(layout.ramBase + sp - slot, true), 0x12345678);
        assert.equal(view.getUint32(layout.ramBase + sp + 0x20000 - slot, true), 0);
    });

    test(`a push below the stack's run misses the cached delta (${bits})`, ()=>{
        const layout = ownLayout({ ramSize: 1 << 20, bits });
        const memory = new WebAssembly.Memory({ initial: pagesFor(layout, tablesSize(layout)) });
        const view = new DataView(memory.buffer);
        const pc = 0x10000;
        const sp = 0x40002;
        new Uint8Array(memory.buffer).set([0x51, 0x5b, 0xf4], layout.ramBase + pc);
        view.setUint32(layout.regs + 4 * (bits / 8), sp, true);
        view.setUint32(layout.eip, pc, true);
        // The frame below esp's is not readable (CHECK, a closed page): the thread's run,
        // which core names readable (decisions B13), starts at esp's frame, and the push
        // lands below it.
        view.setUint32(/** @type {number} */ (layout.stackLo), 0x40000, true);
        view.setUint32(/** @type {number} */ (layout.stackHi), sp + 0x1000, true);
        view.setUint8(pageFlagsAt(layout) + 0x3f, PageFlag.INACCESSIBLE);
        view.setUint32(mmuAt(layout) + 3 * 4, FRAME_CHECK | FRAME_CLOSED, true);
        const enter = translatedRead(memory, layout, bits, pc);
        const miss = enter();
        assert.equal(miss >>> 8, STACK_FRAME_MISS);
        assert.equal(view.getUint32(layout.eip, true), pc);
        // The frame readable and the run grown over it: the cached delta serves.
        view.setUint8(pageFlagsAt(layout) + 0x3f, 0);
        view.setUint32(mmuAt(layout) + 3 * 4, 0, true);
        view.setUint32(/** @type {number} */ (layout.stackLo), sp - 0x1000, true);
        assert.equal(enter() & 0xff, Exit.HALT);
    });

    for (const moved of [false, true])
    {
        test(`a thread at its stack's top keeps the stack's delta: the window it proves is the`
            + ` region's own, ${moved ? 'after mov esp' : 'on entry'} (${bits})`, ()=>{
            const layout = ownLayout({ ramSize: 1 << 20, bits });
            const memory = new WebAssembly.Memory({
                initial: pagesFor(layout, tablesSize(layout)) });
            const view = new DataView(memory.buffer);
            const pc = 0x10000;
            const slot = bits / 8;
            // A new thread's frame: esp so close under the top of a 256 KiB stack that the
            // region's reach above it, a slot and a dword, just fits - the span both ways not.
            const [low, high] = [0x40000, 0x80000];
            const sp = high - slot - 4;
            // [mov esp, edx;] push ecx; mov eax, [esp + 2 slots]; pop ebx; hlt
            new Uint8Array(memory.buffer).set([...moved ? [0x89, 0xd4] : [],
                0x51, 0x8b, 0x44, 0x24, 2 * slot, 0x5b, 0xf4], layout.ramBase + pc);
            view.setUint32(layout.ramBase + sp + slot, 0x2468ace0, true);
            view.setUint32(layout.regs + 4 * slot, moved ? low + 0x20000 : sp, true);
            view.setUint32(layout.regs + 2 * slot, sp, true);
            view.setUint32(layout.eip, pc, true);
            writeStackBounds(view, layout, low, high);
            const exit = translatedRead(memory, layout, bits, pc)();
            assert.deepEqual([exit & 0xff, exit >>> 8], [Exit.HALT, 0]);
            assert.equal(view.getUint32(layout.regs, true), 0x2468ace0);
        });
    }

    test(`a thread entering a block of a region at its stack's top proves that block's window,`
        + ` not the span both ways (${bits})`, ()=>{
        const layout = ownLayout({ ramSize: 1 << 20, bits });
        const memory = new WebAssembly.Memory({ initial: pagesFor(layout, tablesSize(layout)) });
        const view = new DataView(memory.buffer);
        const pc = 0x10000;
        const slot = bits / 8;
        // push ecx; jmp L; hlt; L: push ecx; pop ebx; mov eax, [esp + slot]; hlt - L's esp a
        // slot under the entry's: its window a slot below it and a slot and a dword above.
        new Uint8Array(memory.buffer).set([0x51, 0xeb, 0x01, 0xf4,
            0x51, 0x5b, 0x8b, 0x44, 0x24, slot, 0xf4], layout.ramBase + pc);
        const [low, high] = [0x40000, 0x80000];
        const sp = high - slot - 4;
        view.setUint32(layout.ramBase + sp + slot, 0x13579bdf, true);
        view.setUint32(layout.regs + 4 * slot, sp, true);
        view.setUint32(layout.eip, pc + 4, true);
        writeStackBounds(view, layout, low, high);
        const exit = translatedRead(memory, layout, bits, pc, 0, undefined, pc + 4)();
        assert.deepEqual([exit & 0xff, exit >>> 8], [Exit.HALT, 0]);
        assert.equal(view.getUint32(layout.regs, true), 0x13579bdf);
    });

    test(`fixed-address fallback reads the tagged frame and preserves its fault PC (${bits})`, ()=>{
        const layout = ownLayout({ ramSize: 1 << 20, bits });
        const memory = new WebAssembly.Memory({ initial: pagesFor(layout, tablesSize(layout)) });
        const view = new DataView(memory.buffer);
        const bytes = new Uint8Array(memory.buffer);
        const address = 0x30004;
        const pc = 0x10000;
        // mov eax, [absolute disp32]; hlt. SIB with no base is absolute in both modes.
        bytes.set([0x8b, 0x04, 0x25, ...le(address), 0xf4], layout.ramBase + pc);
        view.setUint32(mmuAt(layout) + 3 * 4, 0x10000 | FRAME_CHECK | FRAME_CLOSED, true);
        view.setUint32(layout.ramBase + 0x40004, 0x12345678, true);
        view.setUint32(layout.eip, pc, true);
        // CLOSED alone, the address's own page open: read in place through the delta.
        assert.equal(translatedRead(memory, layout, bits, pc)() & 0xff, Exit.HALT);
        assert.equal(view.getUint32(layout.regs, true), 0x12345678);
        // Its page closed: the region leaves before it, and the fallback faults there.
        view.setUint32(layout.regs, 0, true);
        view.setUint32(layout.eip, pc, true);
        bytes[pageFlagsAt(layout) + (address >>> 12)] = PageFlag.INACCESSIBLE;
        const miss = translatedRead(memory, layout, bits, pc)();
        assert.equal(miss >>> 8, FIXED_FRAME_MISS);
        assert.equal(view.getUint32(layout.eip, true), pc);
        const fallback = translatedRead(memory, layout, bits, pc, 2);
        assert.equal(fallback() & 0xff, Exit.FAULT);
        assert.equal(view.getUint32(layout.eip, true), pc);
        assert.equal(view.getUint32(layout.regs, true), 0);
    });

    test(`a frame miss at an inner block leaves there, the stack's before the fixed's (${bits})`,
        ()=>{
            const pc = 0x10000;
            const address = 0x30004;
            // mov eax, [address]; push ecx; pop ebx; test eax, eax; jz L; nop;
            // L: push ecx; pop ebx; hlt
            const code = [0x8b, 0x04, 0x25, ...le(address), 0x51, 0x5b, 0x85, 0xc0, 0x74, 0x01,
                0x90, 0x51, 0x5b, 0xf4];
            const inner = pc + 14;
            /** @param {boolean} stackMiss @param {boolean} fixedMiss */
            const enterInner = (stackMiss, fixedMiss)=>{
                const layout = ownLayout({ ramSize: 1 << 20, bits });
                const memory = new WebAssembly.Memory({
                    initial: pagesFor(layout, tablesSize(layout)) });
                const view = new DataView(memory.buffer);
                new Uint8Array(memory.buffer).set(code, layout.ramBase + pc);
                // The push lands below the stack's run on a closed page (as above), or well
                // inside a run of its own.
                const sp = stackMiss ? 0x40002 : 0x48000;
                view.setUint32(layout.regs + 4 * (bits / 8), sp, true);
                view.setUint32(/** @type {number} */ (layout.stackLo), 0x40000, true);
                view.setUint32(/** @type {number} */ (layout.stackHi), sp + 0x1000, true);
                view.setUint32(mmuAt(layout) + 4 * 4, 0x10000, true);
                view.setUint32(mmuAt(layout) + 3 * 4, 0x10000 | FRAME_CHECK | FRAME_CLOSED, true);
                if (stackMiss)
                {
                    view.setUint8(pageFlagsAt(layout) + 0x3f, PageFlag.INACCESSIBLE);
                }
                if (fixedMiss)
                {
                    view.setUint8(pageFlagsAt(layout) + (address >>> 12), PageFlag.INACCESSIBLE);
                }
                view.setUint32(layout.eip, pc, true);
                const exit = translatedRead(memory, layout, bits, pc, 0, undefined, inner)();
                return [exit & 0xff, exit >>> 8, view.getUint32(layout.eip, true)];
            };
            assert.deepEqual(enterInner(true, false), [Exit.UNTRANSLATED, STACK_FRAME_MISS, inner]);
            assert.deepEqual(enterInner(false, true), [Exit.UNTRANSLATED, FIXED_FRAME_MISS, inner]);
            assert.deepEqual(enterInner(true, true), [Exit.UNTRANSLATED, STACK_FRAME_MISS, inner]);
            assert.equal(enterInner(false, false)[0], Exit.HALT);
        });

    test(`a frame miss's way out weighs little beside the blocks it may leave at (${bits})`, ()=>{
        // A function of 81 blocks that checks the stack's window and a fixed frame at its
        // entry: mov eax, [0x30004]; then 40 times push ecx; pop ebx; test eax, eax;
        // jz +1; nop; and hlt.
        const layout = ownLayout({ ramSize: 1 << 20, bits });
        const bytes = new Uint8Array(1 << 20);
        const pc = 0x10000;
        const code = [0x8b, 0x04, 0x25, ...le(0x30004)];
        for (let i = 0; i < 40; i++)
        {
            code.push(0x51, 0x5b, 0x85, 0xc0, 0x74, 0x01, 0x90);
        }
        code.push(0xf4);
        bytes.set(code, pc);
        const region = formRegion(a=>bytes[a], pc, bits === 64 ? { mode: MODE_64 } : {});
        const builder = new ModuleBuilder();
        const ctx = prepareModule(builder, layout, features(), {}, {});
        const unit = emitRegion(ctx, region, {});
        finishModule(ctx, [unit.functionIndex]);
        const weight = builder.toBytes().length / code.length;
        // The block entered found by one table for both misses: 18 519 bytes of wasm (32-bit)
        // and 21 146 (64-bit), where a compare of the label for each block at each miss made
        // 20 113 and 22 740.
        assert.ok(weight < (bits === 32 ? 67 : 76), `${weight.toFixed(1)} wasm bytes a guest byte`);
    });

    test(`a frame miss at the entry leaves at the block entered, of many (${bits})`, ()=>{
        // The function above, entered at each of its blocks with the stack's window missed:
        // a table that big has its blocks' distances four to an i64.
        const pc = 0x10000;
        const code = [0x8b, 0x04, 0x25, ...le(0x30004)];
        for (let i = 0; i < 40; i++)
        {
            code.push(0x51, 0x5b, 0x85, 0xc0, 0x74, 0x01, 0x90);
        }
        code.push(0xf4);
        const layout = ownLayout({ ramSize: 1 << 20, bits });
        const memory = new WebAssembly.Memory({ initial: pagesFor(layout, tablesSize(layout)) });
        const view = new DataView(memory.buffer);
        new Uint8Array(memory.buffer).set(code, layout.ramBase + pc);
        // The push lands below the stack's run, on a closed page (as above).
        const sp = 0x40002;
        view.setUint32(/** @type {number} */ (layout.stackLo), 0x40000, true);
        view.setUint32(/** @type {number} */ (layout.stackHi), sp + 0x1000, true);
        view.setUint8(pageFlagsAt(layout) + 0x3f, PageFlag.INACCESSIBLE);
        view.setUint32(mmuAt(layout) + 3 * 4, FRAME_CHECK | FRAME_CLOSED, true);
        const region = formRegion(a=>code[a - pc] ?? 0xf4, pc,
            bits === 64 ? { mode: MODE_64 } : {});
        const starts = region.blocks.map(block=>block.start).filter(start=>start !== pc);
        assert.ok(starts.length > 40);
        for (const start of starts)
        {
            view.setUint32(layout.regs + 4 * (bits / 8), sp, true);
            const exit = translatedRead(memory, layout, bits, pc, 0, undefined, start)();
            assert.deepEqual([exit & 0xff, exit >>> 8, view.getUint32(layout.eip, true)],
                [Exit.UNTRANSLATED, STACK_FRAME_MISS, start]);
        }
    });

    test(`a read through the frame table weighs little beside its x86 (${bits})`, ()=>{
        // A pointer chase, each load's base the last one's value, so none shares a group:
        // 40 times mov eax, [ecx + 8]; mov ecx, [eax + 4]; and hlt.
        const layout = ownLayout({ ramSize: 1 << 20, bits });
        const bytes = new Uint8Array(1 << 20);
        const pc = 0x10000;
        const code = [];
        for (let i = 0; i < 40; i++)
        {
            code.push(0x8b, 0x41, 0x08, 0x8b, 0x48, 0x04);
        }
        code.push(0xf4);
        bytes.set(code, pc);
        const region = formRegion(a=>bytes[a], pc, bits === 64 ? { mode: MODE_64 } : {});
        const builder = new ModuleBuilder();
        const ctx = prepareModule(builder, layout, features(), {}, {});
        const unit = emitRegion(ctx, region, {});
        finishModule(ctx, [unit.functionIndex]);
        const weight = builder.toBytes().length / code.length;
        // Each load's rare exits one test and one way out (`takeFrameEntry`).
        assert.ok(weight < 60, `${weight.toFixed(1)} wasm bytes a guest byte`);
    });

    test(`return from a host trap rechecks the fixed frame at the resumed PC (${bits})`, ()=>{
        const layout = ownLayout({ ramSize: 1 << 20, bits });
        const memory = new WebAssembly.Memory({ initial: pagesFor(layout, tablesSize(layout)) });
        const view = new DataView(memory.buffer);
        const pc = 0x10000;
        const address = 0x30004;
        new Uint8Array(memory.buffer).set([0x66, 0xba, 0x77, 0xb0, 0xef,
            0x8b, 0x04, 0x25, ...le(address), 0xf4], layout.ramBase + pc);
        view.setUint32(layout.eip, pc, true);
        const enter = translatedRead(memory, layout, bits, pc, 0, ()=>{
            // Trimmed while the trap ran: the frame's delta is no place to read.
            view.setUint32(mmuAt(layout) + 3 * 4, FRAME_CHECK | FRAME_TRIMMED, true);
            return 0;
        });
        const exit = enter();
        assert.equal(exit & 0xff, Exit.UNTRANSLATED);
        assert.equal(exit >>> 8, FIXED_FRAME_MISS);
        assert.equal(view.getUint32(layout.eip, true), pc + 5);
    });

    test(`only an explicit readThrough range opens a tagged closed page for reads (${bits})`, ()=>{
        const layout = ownLayout({ ramSize: 1 << 20, bits });
        const memory = new WebAssembly.Memory({ initial: pagesFor(layout, tablesSize(layout)) });
        const guest = new BlockMemory(memory, layout, null, { faultEip: CODE });
        const address = 0x7ffe0000;
        guest.pageFlags[address >>> 12] = PageFlag.INACCESSIBLE;
        guest.frames[address >>> Tables.MMU_SHIFT] = FRAME_CHECK | FRAME_CLOSED;
        guest.ramBytes[guest.wrapped(address)] = 0x78;
        const fault = { vector: 13, address, write: false };
        assert.throws(()=>guest.read(address, 1), fault);
        guest.readThrough = [[address, address + 4096]];
        assert.equal(guest.read(address, 1), 0x78);
        assert.throws(()=>guest.write(address, 1, 0x56), { ...fault, write: true });
    });
}


for (const atEntry of [false, true])
{
    test(`fiber crosses a frame seam (${atEntry ? 'on entry' : 'after mov esp'})`, async()=>{
        const machine = createMachine({ ramSize: 16 << 20, config: { hotThreshold: 2 } });
        try
        {
            const { memory, layout } = machine;
            const view = new DataView(memory.buffer);
            view.setUint32(mmuAt(layout) + 4 * 4, 0x20000, true);
            machine.runtime.framesWritten?.(4, 5);
            view.setUint32(layout.ramBase + 0x60000, 0x12345678, true);
            view.setUint32(layout.ramBase + 0x40000, 0x87654321, true);
            view.setUint32(/** @type {number} */ (layout.stackLo), STACK - 0x10000, true);
            view.setUint32(/** @type {number} */ (layout.stackHi), STACK + 0x10000, true);
            // mov ecx,100; loop: mov esp,0x3fffc; pop eax; pop ebx; dec ecx; jnz loop; hlt
            if (atEntry)
            {
                // The final pop crosses the frame after the loop is already hot.
                machine.load(CODE, [0xb9, ...le(100), 0x5b, 0x49, 0x75, 0xfc, 0xf4]);
            }
            else
            {
                machine.load(CODE, [0xb9, ...le(100), 0xbc, ...le(0x3fffc), 0x58, 0x5b,
                    0x49, 0x75, 0xf6, 0xf4]);
            }
            machine.setReg('esp', atEntry ? 0x40000 - 99 * 4 : STACK);
            machine.setReg('eip', CODE);
            const stop = await machine.run({ maxInstructions: 2000 });
            assert.equal(stop.reason, 'halt');
            assert.ok(stop.translated > 0);
            assert.equal(machine.reg('ebx'), 0x12345678);
        }
        finally
        {
            machine.dispose();
        }
    });
}


for (const word of /** @type {const} */ ([4, 8]))
{
    test(`a balanced stack block retains the extent of both pushes (slot ${word})`, ()=>{
        const bytes = [0x50, 0x51, 0x59, 0x58, 0xf4];
        const region = formRegion(address=>bytes[address] ?? 0xf4, 0,
            word === 8 ? { mode: MODE_64 } : {});
        openTables();
        try
        {
            const row = f64Table(6);
            assert.ok(stackWindow(region.blocks[0], word, ()=>false, row, 0,
                registerValues(word * 2)));
            assert.deepEqual(Array.from(row), [-2 * word, 0, 0, 0, 0, 1]);
        }
        finally
        {
            closeTables();
        }
    });

    test(`esp moved anywhere starts a segment of its own (slot ${word})`, ()=>{
        // push eax; mov esp, ebp; push ecx; pop ecx; hlt
        const bytes = [0x50, ...(word === 8 ? [0x48] : []), 0x89, 0xec, 0x51, 0x59, 0xf4];
        const region = formRegion(address=>bytes[address] ?? 0xf4, 0,
            word === 8 ? { mode: MODE_64 } : {});
        const moves = (/** @type {{ op: string }} */ ins)=>ins.op === 'mov';
        openTables();
        try
        {
            const row = f64Table(6);
            assert.ok(stackWindow(region.blocks[0], word, moves, row, 0,
                registerValues(word * 2)));
            assert.deepEqual(Array.from(row), [-word, 0, -word, 0, 0, 2]);
        }
        finally
        {
            closeTables();
        }
    });
}

/**
 * Loose stacks' gate: every kind of access a loose module
 * leaves untested through the stack - a run of pushes and pops, esp plus a displacement,
 * a frame off ebp moved from esp in branches entered both ways, a call and its return, a
 * push from esp at its stack's top, the other instructions that reach the stack, a block
 * entered from outside its region whose window it inherits, as an exception's handler
 * is, that window off ebp or off a register moved into esp, a leaf called with the stack
 * in a register entered with the program's data in it - run with the thread's stack
 * where it is and again with its run of frames elsewhere in the RAM. The program cannot
 * tell: the registers and the stack's bytes, read through the table, are the same.
 */
const LOOSE_KINDS = /** @type {const} */ ([
    // push eax; push ecx; push edx; push ebx; pop esi; pop edi; pop ebx; pop edx; hlt
    ['a run of pushes and pops', [0x50, 0x51, 0x52, 0x53, 0x5e, 0x5f, 0x5b, 0x5a, 0xf4], 0x7ff00],
    // sub esp, 32; mov [esp + 4], ecx; mov [esp + 28], edx; mov eax, [esp + 4];
    // add eax, [esp + 28]; add esp, 32; hlt
    ['esp and a displacement', [0x83, 0xec, 0x20, 0x89, 0x4c, 0x24, 0x04, 0x89, 0x54, 0x24,
        0x1c, 0x8b, 0x44, 0x24, 0x04, 0x03, 0x44, 0x24, 0x1c, 0x83, 0xc4, 0x20, 0xf4], 0x7ff00],
    // push ebp; mov ebp, esp; sub esp, 16; mov [ebp - 8], ecx; test ecx, ecx; jz L2;
    // mov [ebp - 4], edx; jmp L3; L2: mov dword [ebp - 4], 7; L3: mov eax, [ebp - 4];
    // add eax, [ebp - 8]; mov esp, ebp; pop ebp; hlt - L2 entered past the block that
    // checked the frame's window, the way an exception's path is
    ['a frame off ebp, a branch past its check', [0x55, 0x89, 0xe5, 0x83, 0xec, 0x10, 0x89,
        0x4d, 0xf8, 0x85, 0xc9, 0x74, 0x05, 0x89, 0x55, 0xfc, 0xeb, 0x07, 0xc7, 0x45, 0xfc, 7, 0,
        0, 0, 0x8b, 0x45, 0xfc, 0x03, 0x45, 0xf8, 0x89, 0xec, 0x5d, 0xf4], 0x7ff00],
    // call L; hlt; L: mov eax, [esp]; push ecx; pop ebx; ret
    ['a call and its return', [0xe8, 0x01, 0, 0, 0, 0xf4, 0x8b, 0x04, 0x24, 0x51, 0x5b, 0xc3],
        0x7ff00],
    // push ecx; push edx; mov eax, [esp + 4]; pop ebx; pop esi; hlt - from the stack's top
    ["a push from esp at its stack's top", [0x51, 0x52, 0x8b, 0x44, 0x24, 0x04, 0x5b, 0x5e,
        0xf4], 0x80000],
    // sub esp, 16; mov dword [esp + 4], 7; inc dword [esp + 4]; xchg [esp + 4], ecx;
    // add [esp + 8], ecx; mov eax, [esp + 8]; add esp, 16; hlt - an immediate, a
    // read-modify-write and an exchange through esp
    ['other instructions through esp', [0x83, 0xec, 0x10, 0xc7, 0x44, 0x24, 0x04, 7, 0, 0, 0,
        0xff, 0x44, 0x24, 0x04, 0x87, 0x4c, 0x24, 0x04, 0x01, 0x4c, 0x24, 0x08, 0x8b, 0x44,
        0x24, 0x08, 0x83, 0xc4, 0x10, 0xf4], 0x7ff00],
    // push ebp; mov ebp, esp; sub esp, 16; jmp L; hlt; L: mov [ebp - 4], ecx;
    // mov eax, [ebp - 4]; add eax, [ebp - 8]; mov esp, ebp; pop ebp; hlt - entered at L,
    // ebp and esp as the first four instructions leave them
    ['a block entered from outside its region', [0x55, 0x89, 0xe5, 0x83, 0xec, 0x10, 0xeb,
        0x01, 0xf4, 0x89, 0x4d, 0xfc, 0x8b, 0x45, 0xfc, 0x03, 0x45, 0xf8, 0x89, 0xec, 0x5d,
        0xf4], 0x7feec, 9, 0x7fefc],
    // mov ecx, esp; sub ecx, 32; mov [ecx + 4], edx; mov esp, ecx; jmp L; hlt;
    // L: mov eax, [esp + 4]; add esp, 32; hlt - entered at L: its window off esp stands
    // for one off ecx, as after an `alloca`
    ['a window moved into esp, entered from outside', [0x89, 0xe1, 0x83, 0xe9, 0x20, 0x89,
        0x51, 0x04, 0x89, 0xcc, 0xeb, 0x01, 0xf4, 0x8b, 0x44, 0x24, 0x04, 0x83, 0xc4, 0x20,
        0xf4], 0x7fee0, 13],
    // lea ecx, [esp + 8]; call F; hlt; F: push ecx; mov esi, ecx; lea ecx, [esi + 4];
    // mov [ecx], ebx; mov eax, [ecx]; pop edx; ret - F, a leaf formed into the region its
    // caller is in, entered there from outside with ecx at the program's data and the
    // return to the hlt on the stack
    ['a leaf called with the stack in a register, entered with data in it', [0x8d, 0x4c,
        0x24, 0x08, 0xe8, 0x01, 0, 0, 0, 0xf4, 0x51, 0x8b, 0xf1, 0x8d, 0x4e, 0x04, 0x89, 0x19,
        0x8b, 0x01, 0x5a, 0xc3], 0x7ff00, 10, 0x66666666, 9],
]);

for (const [kind, code, sp, entry = 0, ebp = 0x66666666, returnTo = -1] of LOOSE_KINDS)
{
    for (const ecx of [0, 0x1234])
    {
        test(`a loose stack's ${kind} reads and writes where the stack lies, its frames`
            + ` anywhere (ecx ${ecx})`, ()=>{
            const [low, high] = [0x40000, 0x80000];
            /** @param {number} moved where the stack's run lies from where it is */
            const runAt = moved=>{
                const layout = ownLayout({ ramSize: 1 << 20 });
                const memory = new WebAssembly.Memory({ initial: pagesFor(layout,
                    tablesSize(layout)) });
                const view = new DataView(memory.buffer);
                const pc = 0x10000;
                new Uint8Array(memory.buffer).set(code, layout.ramBase + pc);
                const table = new Uint32Array(memory.buffer, mmuAt(layout), Tables.MMU_SIZE / 4);
                for (let frame = low >>> 16; frame < high >>> 16; frame++)
                {
                    table[frame] = moved;
                }
                // What the stack holds around esp, where its frames lie.
                const stack = new Uint8Array(memory.buffer, layout.ramBase + moved + sp - 0x40,
                    0x80);
                stack.forEach((_, at)=>{
                    stack[at] = at * 7 + 1;
                });
                if (returnTo >= 0)
                {
                    new DataView(stack.buffer, stack.byteOffset + 0x40).setUint32(0,
                        pc + returnTo, true);
                }
                markSeams(table, (low >>> 16) - 1, high >>> 16);
                const registers = [0x11111111, ecx, 0x33333333, 0x44444444, sp, ebp,
                    0x77777777, 0x88888888];
                registers.forEach((value, at)=>view.setUint32(layout.regs + 4 * at, value, true));
                view.setUint32(layout.eip, pc + entry, true);
                writeStackBounds(view, layout, low, high);
                const exit = translatedRead(memory, layout, 32, pc, 0, undefined, pc + entry,
                    { looseStacks: true })();
                assert.deepEqual([exit & 0xff, exit >>> 8], [Exit.HALT, 0]);
                return { registers: Array.from({ length: 8 }, (_, at)=>
                    view.getUint32(layout.regs + 4 * at, true)), stack: [...stack],
                // The program's data below the stack, at its own place in both runs.
                data: [...new Uint8Array(memory.buffer, layout.ramBase + 0x1200, 0x40)] };
            };
            assert.deepEqual(runAt(0x40000), runAt(0), 'the same with the stack moved');
        });
    }
}

test('a hot fixed-address load runs translated after its frame requires CHECK', async()=>{
    const machine = createMachine({ ramSize: 16 << 20, config: { hotThreshold: 2 } });
    try
    {
        const address = 0x30004;
        machine.load(CODE, [0xb9, ...le(5000), 0xa1, ...le(address), 0x49, 0x75, 0xf8, 0xf4]);
        machine.load(address, [0x78, 0x56, 0x34, 0x12, 0xff]);
        machine.setReg('esp', STACK);
        machine.setReg('eip', CODE);
        const first = await machine.run({ maxInstructions: 30000 });
        assert.ok(first.translated > 0);
        const { layout, memory } = machine;
        const view = new DataView(memory.buffer);
        view.setUint32(mmuAt(layout) + (address >>> Tables.MMU_SHIFT) * 4,
            FRAME_CHECK | FRAME_CLOSED, true);
        view.setUint8(pageFlagsAt(layout) + (address >>> 12) + 1, PageFlag.INACCESSIBLE);
        machine.runtime.framesWritten?.(address >>> Tables.MMU_SHIFT,
            (address >>> Tables.MMU_SHIFT) + 1);
        machine.setReg('eip', CODE);
        const second = await machine.run({ maxInstructions: 30000 });
        assert.equal(second.reason, 'halt');
        assert.ok(second.translated > 5000);
        assert.equal(machine.reg('eax'), 0x12345678);
    }
    finally
    {
        machine.dispose();
    }
});

for (const indexed of [false, true])
{
    test(`stack operand outside its run (${indexed ? 'register' : 'disp32'})`, async()=>{
        const machine = createMachine({ ramSize: 16 << 20, config: { hotThreshold: 2 } });
        try
        {
            const { layout, memory } = machine;
            const view = new DataView(memory.buffer);
            view.setUint32(mmuAt(layout) + 4 * 4, 0x20000, true);
            machine.runtime.framesWritten?.(4, 5);
            view.setUint32(layout.ramBase + 0x60000, 0x12345678, true);
            view.setUint32(layout.ramBase + 0x40000, 0x87654321, true);
            view.setUint32(/** @type {number} */ (layout.stackLo), 0x30000, true);
            view.setUint32(/** @type {number} */ (layout.stackHi), 0x40000, true);
            // mov ecx,100; mov ebx,0x8000; loop: mov eax,fs:[esp+ebx]; dec ecx; jnz loop; hlt
            const load = indexed ? [0x64, 0x8b, 0x04, 0x1c] : [0x8b, 0x84, 0x24, ...le(0x8000)];
            machine.load(CODE, [0xb9, ...le(100), 0xbb, ...le(0x8000), ...load,
                0x49, 0x75, 256 - load.length - 3, 0xf4]);
            machine.setReg('esp', 0x38000);
            machine.setReg('eip', CODE);
            const stop = await machine.run({ maxInstructions: 2000 });
            assert.equal(stop.reason, 'halt');
            assert.ok(stop.translated > 0);
            assert.equal(machine.reg('eax'), 0x12345678);
        }
        finally
        {
            machine.dispose();
        }
    });
}

test('balanced pushes below a fiber stack top write the previous virtual frame', async()=>{
    const machine = createMachine({ ramSize: 16 << 20, config: { hotThreshold: 2 } });
    try
    {
        const { layout, memory } = machine;
        const view = new DataView(memory.buffer);
        view.setUint32(mmuAt(layout) + 4 * 4, 0x20000, true);
        machine.runtime.framesWritten?.(4, 5);
        view.setUint32(/** @type {number} */ (layout.stackLo), STACK - 0x10000, true);
        view.setUint32(/** @type {number} */ (layout.stackHi), STACK + 0x10000, true);
        // mov ecx,100; loop: push ecx; pop ebx; dec ecx; jnz loop; hlt
        machine.load(CODE, [0xb9, ...le(100), 0x51, 0x5b, 0x49, 0x75, 0xfb, 0xf4]);
        machine.setReg('esp', 0x40000);
        machine.setReg('eip', CODE);
        const stop = await machine.run({ maxInstructions: 2000 });
        assert.equal(stop.reason, 'halt');
        assert.ok(stop.translated > 100);
        assert.equal(view.getUint32(layout.ramBase + 0x3fffc, true), 1);
        assert.equal(view.getUint32(layout.ramBase + 0x5fffc, true), 0);
    }
    finally
    {
        machine.dispose();
    }
});

test('the prologue rejects a push before the first byte of a stack run', ()=>{
    const machine = createTestMachine({ precise: false, looseStacks: true });
    const pc = 0x10000;
    machine.write(pc, [0x51, 0x5b, 0xf4]);
    machine.setReg('esp', 0x40000);
    const { memory, layout } = machine;
    const view = new DataView(memory.buffer);
    view.setUint32(/** @type {number} */ (layout.stackLo), 0x40000, true);
    view.setUint32(/** @type {number} */ (layout.stackHi), 0x50000, true);
    assert.deepEqual(machine.translate(pc).run(pc),
        { kind: Exit.UNTRANSLATED, vector: STACK_FRAME_MISS });
    assert.equal(machine.reg('esp'), 0x40000);
});

/**
 * A loop that only reads, summing `count` dwords from `start` by `stride`, twenty times:
 * its registers after, on a machine whose frames the table puts in `order`'s seeded order,
 * or where they are.
 *
 * @param {number | null} order @param {number} start @param {number} count
 * @param {number} stride
 */
async function sumLoop(order, start, count, stride){
    const machine = createMachine({ ramSize: 16 << 20, config: { hotThreshold: 2 } });
    try
    {
        if (order !== null)
        {
            scrambleFrames(machine.memory, machine.layout, order, [[STACK - STACK_RUN,
                STACK + STACK_RUN]]);
            machine.runtime.framesWritten?.();
        }
        // mov edx, 20; outer: mov esi, start; mov ecx, count; xor eax, eax;
        // inner: add eax, [esi]; add esi, stride; dec ecx; jnz inner;
        // add ebx, eax; dec edx; jnz outer; hlt
        const code = [0xba, ...le(20)];
        const outer = code.length;
        code.push(0xbe, ...le(start), 0xb9, ...le(count), 0x31, 0xc0);
        const inner = code.length;
        code.push(0x03, 0x06, 0x83, 0xc6, stride & 0xff, 0x49);
        code.push(0x0f, 0x85, ...le(inner - (code.length + 6)));
        code.push(0x01, 0xc3, 0x4a);
        code.push(0x0f, 0x85, ...le(outer - (code.length + 6)), 0xf4);
        machine.load(CODE, code);
        const low = Math.min(start, start + stride * count) - 16;
        machine.load(low, Array.from({ length: Math.abs(stride * count) + 32 },
            (_, i)=>(low + i) * 13 & 0xff));
        machine.setReg('esp', STACK);
        machine.setReg('eip', CODE);
        const stop = await machine.run({ maxInstructions: 50_000_000 });
        return { stop: stop.reason, translated: stop.translated > 0,
            registers: ['eax', 'ebx', 'esi'].map(name=>machine.reg(name) >>> 0) };
    }
    finally
    {
        machine.dispose();
    }
}

// A loop's reads, cleared for many turns by one window test (`emitReadLoop`), reach no
// further than the frame table's entry for the window's first frame can vouch for: past
// it each frame may lie anywhere, and the reads went to the first frame's neighbours.
test('a loop that only reads, over many frames, reads where the table put them', async()=>{
    for (const [start, count, stride] of [[0x2fff0, 0x10000, 4], [0x58000, 0x10000, 4],
        [0x90000, 0x8000, -4], [0x20000, 0x30000, 4], [0x3fff8, 0x2000, 4]])
    {
        const where = await sumLoop(null, start, count, stride);
        assert.ok(where.translated, 'translated code ran');
        for (const order of [77, 1234, 99991])
        {
            assert.deepEqual(await sumLoop(order, start, count, stride), where,
                `0x${start.toString(16)}, ${count} turns of ${stride}, order ${order}`);
        }
    }
});

/**
 * One region of a loop summing `count` dwords from `start` by `stride` (rsi in long
 * mode), run in translated code alone to its `hlt`: eax and esi after, over frames the
 * table puts in `order`'s seeded order, or where they are.
 *
 * @param {32 | 64} bits @param {number | null} order @param {number} start
 * @param {number} count @param {number} stride
 */
function sumRegion(bits, order, start, count, stride){
    const layout = ownLayout({ ramSize: 1 << 20, bits });
    const memory = new WebAssembly.Memory({ initial: pagesFor(layout, tablesSize(layout)) });
    if (order !== null)
    {
        scrambleFrames(memory, layout, order);
    }
    const bytes = new Uint8Array(memory.buffer);
    const view = new DataView(memory.buffer);
    const place = placeFrames(memory, layout);
    const pc = 0x10000;
    // mov esi, start; mov ecx, count; xor eax, eax;
    // loop: add eax, [esi]; add esi, stride; dec ecx; jnz loop; hlt
    writePlaced(bytes, layout.ramBase, place, pc, [0xbe, ...le(start), 0xb9, ...le(count),
        0x31, 0xc0, 0x03, 0x06, 0x83, 0xc6, stride & 0xff, 0xff, 0xc9, 0x75, 0xf7, 0xf4]);
    const low = Math.min(start, start + stride * count) - 16;
    writePlaced(bytes, layout.ramBase, place, low,
        Array.from({ length: Math.abs(stride * count) + 32 }, (_, i)=>(low + i) * 13 & 0xff));
    view.setUint32(layout.eip, pc, true);
    const region = formRegion(a=>bytes[layout.ramBase + place(a)], pc,
        bits === 64 ? { mode: MODE_64 } : {});
    const builder = new ModuleBuilder();
    const ctx = prepareModule(builder, layout, features(), {}, {});
    const unit = emitRegion(ctx, region, {});
    finishModule(ctx, [unit.functionIndex]);
    builder.exportFunction('region', unit.functionIndex);
    const helpers = new WebAssembly.Instance(new WebAssembly.Module(
        /** @type {Uint8Array<ArrayBuffer>} */ (buildHelpersModule(layout))),
    { env: { memory } }).exports;
    const compiled = new WebAssembly.Instance(new WebAssembly.Module(builder.toBytes()),
        { env: { memory, ...helpers, ...mathImports(), rdtsc: ()=>0, trap: ()=>0 } });
    const exit = enterRegion(/** @type {Function} */ (compiled.exports.region),
        /** @type {number} */ (new Map(unit.labels).get(pc)), 50_000_000, view, layout);
    return { exit: exit & 0xff, eax: view.getUint32(layout.regs, true),
        esi: view.getUint32(layout.regs + 6 * (bits / 8), true) };
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`one region's loop that only reads, over many frames, reads where the table put them`
        + ` (${bits})`, ()=>{
        for (const [start, count, stride] of [[0x2fff0, 0x10000, 4], [0x58000, 0x8000, 4],
            [0x90000, 0x8000, -4], [0x20000, 0x20000, 4], [0x3fff8, 0x2000, 4]])
        {
            const where = sumRegion(bits, null, start, count, stride);
            assert.equal(where.exit, Exit.HALT, 'ran to its hlt');
            for (const order of [77, 1234, 99991])
            {
                assert.deepEqual(sumRegion(bits, order, start, count, stride), where,
                    `0x${start.toString(16)}, ${count} turns of ${stride}, order ${order}`);
            }
        }
    });
}
