/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The frame table (`roadmap/mmu.md`): translated code reaches a frame where
 * the table says it lies in the RAM, not at its own address.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMachine } from '../machine.js';
import { ramAt } from '../testing/frames.js';
import { ModuleBuilder } from '../wasm/encoder.js';
import { features } from '../wasm/features.js';
import { formRegion } from '../region.js';
import { MODE_64 } from '../decode/decoder.js';
import { emitRegion } from './region.js';
import { prepareModule } from './module.js';
import { Tables, mmuAt, nullFrameOf, ownLayout, tablesSize } from '../runtime/layout.js';
import { FRAME_CHECK, FRAME_SEAM, mapFrame } from '@bottlify/cellar';

const CODE = 0x401000;
const STACK = 0xf00000;
/** The frame the program reads and writes, and where the table puts it. */
const VIRTUAL = 0x410000;
const PHYSICAL = 0x510000;

/** @param {number} value */
const le = value=>[value & 0xff, value >> 8 & 0xff, value >> 16 & 0xff, value >>> 24];

/**
 * The dword at a guest address's own place in the RAM, the table not asked: what a
 * test of the table looks at, where the machine's `read` goes through it.
 *
 * @param {{ memory: WebAssembly.Memory, layout: { ramBase: number, runBase?: number } }} m
 * @param {number} address
 */
const raw = (m, address)=>new DataView(m.memory.buffer).getUint32(
    ramAt(m.layout) + m.layout.ramBase + address, true);

/**
 * `data` at a guest address's own place, the table not asked.
 *
 * @param {{ memory: WebAssembly.Memory, layout: { ramBase: number, runBase?: number } }} m
 * @param {number} address @param {number[]} data
 */
const put = (m, address, data)=>new Uint8Array(m.memory.buffer)
    .set(data, ramAt(m.layout) + m.layout.ramBase + address);

test('a frame the table moves is read and written where it lies, by translated code', async()=>{
    const m = await createMachine({ ramSize: 16 << 20, config: { hotThreshold: 2 } });
    try
    {
        // mov ecx, 100; again: mov eax, [VIRTUAL]; mov [VIRTUAL + 4], ecx; dec ecx; jnz again; hlt
        const code = [0xb9, ...le(100), 0xa1, ...le(VIRTUAL), 0x89, 0x0d, ...le(VIRTUAL + 4),
            0x49, 0x75, 0xf2, 0xf4];
        m.load(CODE, code);
        put(m, VIRTUAL, le(0x11111111));
        put(m, PHYSICAL, le(0x22222222));
        new DataView(m.memory.buffer).setUint32(
            mmuAt(m.layout) + (VIRTUAL >>> Tables.MMU_SHIFT) * 4,
            ramAt(m.layout) + PHYSICAL - VIRTUAL, true);
        m.runtime.framesWritten?.(VIRTUAL >>> Tables.MMU_SHIFT, (VIRTUAL >>> Tables.MMU_SHIFT) + 1);
        m.setReg('esp', STACK);
        m.setReg('eip', CODE);
        const stop = await m.run({ maxInstructions: 1_000_000 });
        assert.equal(stop.reason, 'halt');
        assert.ok(stop.translated > 0, 'the loop ran translated');
        assert.equal(m.reg('eax') >>> 0, 0x22222222, 'read from the frame\'s place in the RAM');
        assert.equal(raw(m, PHYSICAL + 4), 1, 'the last store landed there');
        assert.notEqual(raw(m, VIRTUAL + 4), 1, 'and not at the frame own address');
    }
    finally
    {
        m.dispose();
    }
});

test('a displacement past its base register frame finds the frame it lands in', async()=>{
    const m = await createMachine({ ramSize: 16 << 20, config: { hotThreshold: 2 } });
    try
    {
        // mov ebx, VIRTUAL - 8; mov ecx, 100; again: mov eax, [ebx + 0x10];
        // mov [ebx + 0x14], ecx; dec ecx; jnz again; hlt
        const code = [0xbb, ...le(VIRTUAL - 8), 0xb9, ...le(100), 0x8b, 0x43, 0x10,
            0x89, 0x4b, 0x14, 0x49, 0x75, 0xf7, 0xf4];
        m.load(CODE, code);
        put(m, VIRTUAL + 8, le(0x11111111));
        put(m, PHYSICAL + 8, le(0x22222222));
        new DataView(m.memory.buffer).setUint32(
            mmuAt(m.layout) + (VIRTUAL >>> Tables.MMU_SHIFT) * 4,
            ramAt(m.layout) + PHYSICAL - VIRTUAL, true);
        m.runtime.framesWritten?.(VIRTUAL >>> Tables.MMU_SHIFT, (VIRTUAL >>> Tables.MMU_SHIFT) + 1);
        m.setReg('esp', STACK);
        m.setReg('eip', CODE);
        const stop = await m.run({ maxInstructions: 1_000_000 });
        assert.equal(stop.reason, 'halt');
        assert.ok(stop.translated > 0);
        assert.equal(m.reg('eax') >>> 0, 0x22222222,
            'ebx lies in the frame below, ebx + 0x10 in the moved one');
        assert.equal(raw(m, PHYSICAL + 12), 1);
    }
    finally
    {
        m.dispose();
    }
});

test('the interpreter reaches a moved frame where it lies too', async()=>{
    const m = await createMachine({ ramSize: 16 << 20, config: { translate: false } });
    try
    {
        // mov eax, [VIRTUAL]; mov dword [VIRTUAL + 0xfffe], 0x44332211 (across the
        // frame end); hlt
        m.load(CODE, [0xa1, ...le(VIRTUAL), 0xc7, 0x05, ...le(VIRTUAL + 0xfffe),
            ...le(0x44332211), 0xf4]);
        put(m, PHYSICAL, le(0x22222222));
        new DataView(m.memory.buffer).setUint32(
            mmuAt(m.layout) + (VIRTUAL >>> Tables.MMU_SHIFT) * 4,
            ramAt(m.layout) + PHYSICAL - VIRTUAL, true);
        m.runtime.framesWritten?.(VIRTUAL >>> Tables.MMU_SHIFT, (VIRTUAL >>> Tables.MMU_SHIFT) + 1);
        m.setReg('esp', STACK);
        m.setReg('eip', CODE);
        const stop = await m.run({ maxInstructions: 1000 });
        assert.equal(stop.reason, 'halt');
        assert.equal(m.reg('eax') >>> 0, 0x22222222);
        assert.equal(raw(m, PHYSICAL + 0xfffc) >>> 16, 0x2211, 'its half in the moved frame');
        assert.equal(raw(m, VIRTUAL + 0x10000) & 0xffff, 0x4433,
            'the rest in the next, which the table leaves where it is');
    }
    finally
    {
        m.dispose();
    }
});

test('mapping a frame past the RAM marks the seams about it, taking it back closes it', async()=>{
    const m = await createMachine({ ramSize: 16 << 20 });
    try
    {
        const table = new Uint32Array(m.memory.buffer, mmuAt(m.layout), Tables.MMU_SIZE / 4);
        const [a, b] = [0x400, 0x401];
        // Two frames past the RAM given the RAM's frames 0x21 and 0x20: apart.
        mapFrame(table, nullFrameOf(m.layout), a, 0x210000);
        mapFrame(table, nullFrameOf(m.layout), b, 0x200000);
        assert.equal(table[a], (0x210000 - a * 0x10000 | FRAME_SEAM) >>> 0,
            'a: its next apart');
        assert.equal(table[b], (0x200000 - b * 0x10000 | FRAME_SEAM) >>> 0,
            'b: next unmapped');
        assert.equal(table[a - 1] & FRAME_SEAM, FRAME_SEAM, 'before a: unmapped, a seam');
        // b given the frame that follows a's: no seam between them.
        mapFrame(table, nullFrameOf(m.layout), b, 0x220000);
        assert.equal(table[a], (0x210000 - a * 0x10000) >>> 0, 'a: its next follows');
        // b taken back: the null frame with CHECK, a seam again before it.
        mapFrame(table, nullFrameOf(m.layout), b, -1);
        assert.equal((table[b] & ~FRAME_SEAM) >>> 0,
            (nullFrameOf(m.layout) - b * 0x10000 | FRAME_CHECK) >>> 0, 'b: the null frame');
        assert.equal(table[a] & FRAME_SEAM, FRAME_SEAM, 'a: its next unmapped');
    }
    finally
    {
        m.dispose();
    }
});

test('a fresh table maps the RAM to its run, each frame past it to a checked null', async()=>{
    const m = await createMachine({ ramSize: 16 << 20 });
    try
    {
        const table = new Uint32Array(m.memory.buffer, mmuAt(m.layout), Tables.MMU_SIZE / 4);
        const ramFrames = (16 << 20) / 0x10000;
        const home = ramAt(m.layout);
        assert.ok(table.subarray(0, ramFrames - 1).every(entry=>entry === home),
            'the RAM: each at its place in the run');
        assert.equal(table[ramFrames - 1], home | FRAME_SEAM,
            'its last frame: none of the RAM next');
        const nullFrame = nullFrameOf(m.layout);
        assert.equal(nullFrame % 0x10000, 0, 'the null frame on a frame');
        assert.ok(nullFrame + 0x10000 + m.layout.ramBase <= m.layout.tables + tablesSize(m.layout),
            'inside the tables');
        for (const frame of [ramFrames, 0x7ffe, 0xffff])
        {
            assert.equal(table[frame], (nullFrame - frame * 0x10000 | FRAME_CHECK) >>> 0,
                `frame 0x${frame.toString(16)}`);
        }
    }
    finally
    {
        m.dispose();
    }
});

// A loop with a conditional call reaches the join both from its own
// entry and from the call's checked return. Neither needs another check.
for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`a single origin reaching a join at two stack depths still needs a proof (${bits})`, ()=>{
        // test cl, 1; jz join; push ebx; join: mov eax, [esp]; pop edx; ret
        const pc = 0x10000;
        const code = [0xf6, 0xc1, 0x01, 0x74, 0x01, 0x53, 0x8b, 0x04, 0x24, 0x5a, 0xc3];
        const region = formRegion(a=>code[a - pc] ?? 0xf4, pc,
            bits === 64 ? { mode: MODE_64 } : {});
        const layout = ownLayout({ ramSize: 16 << 20, bits });
        const context = prepareModule(new ModuleBuilder(), layout, features(), {},
            { hash: true, callReturn: true });
        assert.equal(emitRegion(context, region, {}).stackProofs, 1);
    });

    for (const [convention, cleanup] of /** @type {const} */ ([['cdecl', [0x83, 0xc4]],
        ['stdcall', null]]))
    {
        test(`a join after a ${convention} call is no proof of esp's window (${bits})`, ()=>{
            const word = bits / 8;
            const rex = bits === 64 ? [0x48] : [];
            const pc = 0x10000;
            const callee = 0x20000;
            // push ebp; mov ebp, esp; sub esp, 16; mov [esp+4], eax
            const code = [0x55, ...rex, 0x89, 0xe5, ...rex, 0x83, 0xec, 0x10,
                ...rex, 0x89, 0x44, 0x24, 0x04];
            const loop = code.length;
            // loop: test cl, 1; jz skip; push ebx; call callee; [add esp, word]
            const call = [0x53, 0xe8, 0, 0, 0, 0, ...cleanup === null ? []
                : [...rex, ...cleanup, word]];
            code.push(0xf6, 0xc1, 0x01, 0x74, call.length);
            const at = code.length + 1;
            call.splice(2, 4, ...le(callee - (pc + at + 5)));
            code.push(...call);
            // skip: mov eax, [esp+8]; dec ecx; jnz loop; mov esp, ebp; pop ebp; ret
            code.push(...rex, 0x8b, 0x44, 0x24, 0x08, ...rex, 0xff, 0xc9, 0x75, 0);
            code[code.length - 1] = (loop - code.length) & 0xff;
            code.push(...rex, 0x89, 0xec, 0x5d, 0xc3);
            const region = formRegion(a=>code[a - pc] ?? 0xf4, pc,
                bits === 64 ? { mode: MODE_64 } : {});
            const layout = ownLayout({ ramSize: 16 << 20, bits });
            const context = prepareModule(new ModuleBuilder(), layout, features(), {},
                { hash: true, callReturn: true });
            const unit = emitRegion(context, region, {});
            assert.ok(region.blocks.some(block=>block.start === pc + loop), 'the loop is formed');
            assert.equal(unit.stackProofs, 0);
        });
    }
}
