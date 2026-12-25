/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread's stack whose frames lie apart, as where memory is short: the translator is told of
 * the row its top lies in and of no more (`nameStack`), and a function whose locals reach over
 * an edge between two rows reads its arguments where they are.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { le } from '../../../../../cork/src/testing/frame-programs.js';
import { testAccount } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';

const RAM = 64 << 20;
const FRAME = 0x10000;
const [CODE, SUM, LOW, HIGH] = [0x400000, 0x500000, 0x5d0000, 0x610000];
const FUNCTION = 0x40;
const CALLS = 4000;
const STACK = [LOW, LOW + FRAME, LOW + 2 * FRAME, LOW + 3 * FRAME];
/** The order the stack's frames come in, and where the row its top is in begins. */
const PLACES = [
    { name: 'in one row', order: STACK, from: LOW },
    { name: 'each by itself', order: [...STACK].reverse(), from: HIGH - FRAME },
    { name: 'in two rows', order: [STACK[2], STACK[3], STACK[0], STACK[1]], from: STACK[2] },
];

/**
 * esp taken down through the stack 52 bytes a call, a function of 4 KiB of locals called there
 * that adds up its argument, from past them, into [SUM].
 * @param {32 | 64} bits
 */
function program(bits){
    const wide = bits === 64 ? [0x48] : [];
    // mov ebx, HIGH - 64; mov esi, CALLS; mov edi, SUM
    const code = [0xbb, ...le(HIGH - 64), 0xbe, ...le(CALLS), 0xbf, ...le(SUM)];
    const loop = code.length;
    // L: mov esp, ebx; push esi; call F; add esp, a word
    code.push(...wide, 0x89, 0xdc, 0x56);
    code.push(0xe8, ...le(FUNCTION - (code.length + 5)), ...wide, 0x83, 0xc4, bits / 8);
    // sub ebx, 52; dec esi; jnz L; hlt
    code.push(0x83, 0xeb, 52, 0xff, 0xce, 0x75);
    code.push(loop - (code.length + 1) & 0xff, 0xf4);
    assert.ok(code.length <= FUNCTION);
    code.push(...new Array(FUNCTION - code.length).fill(0xcc));
    // F: lea ecx, [esp - 0x1000]; mov esp, ecx, as a compiler's stack probe leaves it;
    // mov ecx, [esp + 0x1000 + a word]; mov [esp + 16], ecx; add [edi], ecx;
    // add esp, 0x1000; ret
    code.push(...wide, 0x8d, 0x8c, 0x24, ...le(-0x1000), ...wide, 0x89, 0xcc,
        0x8b, 0x8c, 0x24, ...le(0x1000 + bits / 8), 0x89, 0x4c, 0x24, 0x10, 0x01, 0x0f,
        ...wide, 0x81, 0xc4, ...le(0x1000), 0xc3);
    return code;
}

/** @param {32 | 64} bits @param {number[]} order @param {object} cork */
async function run(bits, order, cork){
    const memory = await createMemory({ memory: { hot: RAM } });
    const h = createCorkHost({ memoryBudget: testAccount(), engine, run: memory, memorySize: RAM,
        ...bits === 64 ? { bits, space: 2 ** 33 } : { space: 2 ** 31 }, trapPort: 0x1234,
        entryVector: 0x7000, initialStack: HIGH, closedBelow: FRAME,
        cork: { sliceMs: Infinity, hashSlots: 1 << 12, hotThreshold: 1, worker: false,
            clock: 'virtual', flatSpace: false, ...cork } });
    for (const at of [CODE, SUM, ...order])
    {
        assert.ok(h.back(at, at + FRAME));
    }
    h.writePhysical(CODE, Uint8Array.from(program(bits)));
    const block = h.block();
    const view = new DataView(block.buffer, block.byteOffset, block.byteLength);
    const layout = h.blockLayout();
    h.nameStack(view, layout, LOW, HIGH);
    const named = [view.getUint32(/** @type {number} */ (layout.stackLo), true),
        view.getUint32(/** @type {number} */ (layout.stackHi), true)];
    h.writeReg32('eip', CODE);
    for (let slices = 0; slices < 20_000 && !h.halted(); slices++)
    {
        h.runSlice(97);
        await h.cork().translatePending();
    }
    const left = { sum: h.readU32(SUM), esp: h.readReg32('esp'), halted: h.halted() };
    const { translatedShare, stacksNamed } = h.corkDiagnostics();
    memory.close();
    return { left, named, translatedShare, stacksNamed };
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const { name, order, from } of PLACES)
    {
        test(`a function reads its arguments on a stack whose frames lie ${name}: ${bits} bits`,
            async()=>{
                const { left, named, translatedShare, stacksNamed } = await run(bits, order, {});
                assert.deepEqual(named, [from, HIGH], 'the row its top is in');
                assert.deepEqual(stacksNamed, { all: 1, apart: from > LOW ? 1 : 0 });
                const wanted = await run(bits, order,
                    { translate: false, wasmInterpreter: false });
                assert.equal(wanted.left.sum, CALLS * (CALLS + 1) / 2);
                assert.deepEqual(left, wanted.left);
                assert.ok(translatedShare > 0.9, `${translatedShare} translated`);
            });
    }
}

test('a stack made after the program gave every other page back lies in one row', async()=>{
    const memory = await createMemory({ memory: { hot: RAM } });
    const h = createCorkHost({ memoryBudget: testAccount(), engine, run: memory, memorySize: RAM,
        space: 2 ** 31, trapPort: 0x1234, entryVector: 0x7000, initialStack: HIGH,
        closedBelow: FRAME });
    const heap = 0x1000000;
    assert.ok(h.back(heap, heap + 200 * FRAME, 'heap'));
    for (let at = heap; at < heap + 200 * FRAME; at += 2 * FRAME)
    {
        h.unback(at, at + FRAME);
    }
    h.frames().settle();
    assert.ok(h.back(LOW, HIGH, 'stack'));
    const block = h.block();
    h.nameStack(new DataView(block.buffer, block.byteOffset, block.byteLength), h.blockLayout(),
        LOW, HIGH);
    assert.deepEqual(h.corkDiagnostics().stacksNamed, { all: 1, apart: 0 });
    memory.close();
});
