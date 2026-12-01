/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The frame table's gate (`roadmap/mmu.md`): seeded loops of memory accesses
 * off esi and edi around 64 KiB boundaries - reads, read-modify-writes, byte
 * and word stores, a push from memory and a pop into it, a short `rep movsd`
 * - run with every frame where its address is and again with the frames in a
 * seeded order. The program cannot tell: the registers and every byte it
 * wrote, read back through the machine, are the same. Translated code's group
 * deltas, its lookups, the bulk paths and the interpreters are all on the way.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMachine } from '../machine.js';
import { scrambleFrames } from '../testing/frames.js';

const CODE = 0x401000;
const STACK = 0xf00000;
/** Where the pointers start: about a frame end, so a turn window crosses it, and inside frames. */
const AREAS = [0x2ffc0, 0x7ffe0, 0xa0010, 0x13ff00, 0x38000, 0x88040, 0xa7ff0, 0x148100];
const SPAN = 0x200;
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
        code.push(...forms[pick(forms.length)]());
    }
    if (pick(3) === 0)
    {
        // push esi; push edi; mov ecx, n; cld; rep movsd; pop edi; pop esi
        code.push(0x56, 0x57, 0xb9, ...le(1 + pick(12)), 0xfc, 0xf3, 0xa5, 0x5f, 0x5e);
    }
    // add esi, stride; add edi, stride; dec edx; jnz loop; hlt
    code.push(0x83, 0xc6, stride, 0x83, 0xc7, stride, 0x4a);
    code.push(0x0f, 0x85, ...le(loop - (code.length + 6)), 0xf4);
    return { code, table: table.flatMap(([a, b])=>[...le(a), ...le(b)]) };
}

/**
 * The program's run on a machine whose frames the table puts in `order`'s
 * seeded order, or where they are: its registers and the bytes about the areas.
 *
 * @param {{ code: number[], table: number[] }} program @param {number | null} order
 */
async function run({ code, table }, order, config = { hotThreshold: 2 }){
    const m = createMachine({ ramSize: 16 << 20, config });
    try
    {
        if (order !== null)
        {
            // The stack is one reservation: one run of frames.
            scrambleFrames(m.memory, m.layout, order, [[STACK - 0x10000, STACK + 0x10000]]);
        }
        m.load(CODE, code);
        m.load(POINTERS, table);
        for (const area of AREAS)
        {
            m.load(area - SPAN, Array.from({ length: 3 * SPAN }, (_, i)=>(area + i) * 7 & 0xff));
        }
        m.setReg('esp', STACK);
        m.setReg('eip', CODE);
        const stop = await m.run({ maxInstructions: 2_000_000 });
        return {
            stop: stop.reason,
            translated: stop.translated,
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
    for (let seed = 1; seed <= 200; seed++)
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
