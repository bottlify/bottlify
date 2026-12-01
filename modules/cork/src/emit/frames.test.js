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
import { Tables, mmuAt } from '../runtime/layout.js';

const CODE = 0x401000;
const STACK = 0xf00000;
/** The frame the program reads and writes, and where the table puts it. */
const VIRTUAL = 0x410000;
const PHYSICAL = 0x510000;

/** @param {number} value */
const le = value=>[value & 0xff, value >> 8 & 0xff, value >> 16 & 0xff, value >>> 24];

test('a frame the table moves is read and written where it lies, by translated code', async()=>{
    const m = createMachine({ ramSize: 16 << 20, config: { hotThreshold: 2 } });
    try
    {
        // mov ecx, 100; again: mov eax, [VIRTUAL]; mov [VIRTUAL + 4], ecx; dec ecx; jnz again; hlt
        const code = [0xb9, ...le(100), 0xa1, ...le(VIRTUAL), 0x89, 0x0d, ...le(VIRTUAL + 4),
            0x49, 0x75, 0xf2, 0xf4];
        m.load(CODE, code);
        m.load(VIRTUAL, le(0x11111111));
        m.load(PHYSICAL, le(0x22222222));
        new DataView(m.memory.buffer).setUint32(
            mmuAt(m.layout) + (VIRTUAL >>> Tables.MMU_SHIFT) * 4, PHYSICAL - VIRTUAL, true);
        m.setReg('esp', STACK);
        m.setReg('eip', CODE);
        const stop = await m.run({ maxInstructions: 1_000_000 });
        assert.equal(stop.reason, 'halt');
        assert.ok(stop.translated > 0, 'the loop ran translated');
        assert.equal(m.reg('eax') >>> 0, 0x22222222, 'read from the frame\'s place in the RAM');
        const at = (/** @type {number} */ address)=>new DataView(m.read(address, 4).buffer)
            .getUint32(0, true);
        assert.equal(at(PHYSICAL + 4), 1, 'the last store landed there');
        assert.notEqual(at(VIRTUAL + 4), 1, 'and not at the frame\'s own address');
    }
    finally
    {
        m.dispose();
    }
});

test('a displacement past its base register frame finds the frame it lands in', async()=>{
    const m = createMachine({ ramSize: 16 << 20, config: { hotThreshold: 2 } });
    try
    {
        // mov ebx, VIRTUAL - 8; mov ecx, 100; again: mov eax, [ebx + 0x10];
        // mov [ebx + 0x14], ecx; dec ecx; jnz again; hlt
        const code = [0xbb, ...le(VIRTUAL - 8), 0xb9, ...le(100), 0x8b, 0x43, 0x10,
            0x89, 0x4b, 0x14, 0x49, 0x75, 0xf7, 0xf4];
        m.load(CODE, code);
        m.load(VIRTUAL + 8, le(0x11111111));
        m.load(PHYSICAL + 8, le(0x22222222));
        new DataView(m.memory.buffer).setUint32(
            mmuAt(m.layout) + (VIRTUAL >>> Tables.MMU_SHIFT) * 4, PHYSICAL - VIRTUAL, true);
        m.setReg('esp', STACK);
        m.setReg('eip', CODE);
        const stop = await m.run({ maxInstructions: 1_000_000 });
        assert.equal(stop.reason, 'halt');
        assert.ok(stop.translated > 0);
        assert.equal(m.reg('eax') >>> 0, 0x22222222,
            'ebx lies in the frame below, ebx + 0x10 in the moved one');
        assert.equal(new DataView(m.read(PHYSICAL + 12, 4).buffer).getUint32(0, true), 1);
    }
    finally
    {
        m.dispose();
    }
});

test('the interpreter reaches a moved frame where it lies too', async()=>{
    const m = createMachine({ ramSize: 16 << 20, config: { translate: false } });
    try
    {
        // mov eax, [VIRTUAL]; mov dword [VIRTUAL + 0xfffe], 0x44332211 (across the
        // frame end); hlt
        m.load(CODE, [0xa1, ...le(VIRTUAL), 0xc7, 0x05, ...le(VIRTUAL + 0xfffe),
            ...le(0x44332211), 0xf4]);
        m.load(PHYSICAL, le(0x22222222));
        new DataView(m.memory.buffer).setUint32(
            mmuAt(m.layout) + (VIRTUAL >>> Tables.MMU_SHIFT) * 4, PHYSICAL - VIRTUAL, true);
        m.setReg('esp', STACK);
        m.setReg('eip', CODE);
        const stop = await m.run({ maxInstructions: 1000 });
        assert.equal(stop.reason, 'halt');
        assert.equal(m.reg('eax') >>> 0, 0x22222222);
        assert.deepEqual([...m.read(PHYSICAL + 0xfffe, 2)], [0x11, 0x22],
            'its half in the moved frame');
        assert.deepEqual([...m.read(VIRTUAL + 0x10000, 2)], [0x33, 0x44],
            'the rest in the next, which the table leaves where it is');
    }
    finally
    {
        m.dispose();
    }
});

test('the table is zero, the identity, in a layout nobody wrote it for', ()=>{
    const m = createMachine({ ramSize: 16 << 20 });
    try
    {
        const table = new Uint32Array(m.memory.buffer, mmuAt(m.layout), Tables.MMU_SIZE / 4);
        assert.ok(table.every(entry=>entry === 0));
    }
    finally
    {
        m.dispose();
    }
});
