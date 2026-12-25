/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program that uses esp as a pointer: moved off its thread's stack, a store through it and
 * back, all in one turn. Over translated code the code is made again; into a closed page it
 * faults - as interpreted, at both widths, flat and by the frame table.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { testAccount, testPageFile } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';

const RAM = 64 << 20;
const CODE = 0x400000;
/** Eight bytes of `inc eax` and a ret, on a page of its own. */
const ROUTINE = 0x410000;
const STACK = 0x608000;
/** The stack holds a frame of more than 64 KiB. */
const STACK_LOW = 0x5e0000;
const CLOSED = 0x700000;
/** Another stack. */
const OTHER = 0x800000;

/** The stores, esp at the address written or, of a push, past it. */
const STORES = [
    { name: 'a store at [esp]', 32: '893424', 64: '48893424', past: false },
    { name: 'a push', 32: '56', 64: '56', past: true },
];
const LEAVING = {
    // mov esp, edi - the block that stores moves it.
    'in the block': { 32: '89fc', 64: '4889fc' },
    // mov esp, edi; jmp +0 - another block does.
    'a block before': { 32: '89fceb00', 64: '4889fceb00' },
    // xchg esp, edi; test eax, eax; jz +0.
    'by an exchange': { 32: '87fc85c07400', 64: '4887fc85c07400' },
    // xchg ebp, edi; mov esp, ebp; xchg ebp, edi: as a function lets its frame go.
    'off ebp': { 32: '87ef89ec87ef', 64: '4887ef4889ec4887ef' },
};

/** A process in one run, its code, stack and another stack backed.
 * @param {32 | 64} bits @param {object} cork
 * @param {string[]} [told]  what the journal gets of its stack's stores */
async function machine(bits, cork, told = []){
    const memory = await createMemory({ memory: { hot: 2 ** 27, window: 2 ** 31 } });
    const h = createCorkHost({ memoryBudget: testAccount(), engine, run: memory, memorySize: RAM,
        ...bits === 64 ? { bits, space: 2 ** 33 } : { space: 2 ** 31 }, trapPort: 0x1234,
        entryVector: 0x7000, initialStack: STACK, closedBelow: 0x10000,
        stack: [STACK_LOW, 0x610000], pageFile: testPageFile(),
        onStacksTested: (/** @type {string} */ said)=>told.push(said),
        cork: { sliceMs: Infinity, hashSlots: 1 << 16, hotThreshold: 1, worker: false,
            clock: 'virtual', ...cork } });
    for (const [from, to] of [[CODE, CODE + 0x20000], [STACK_LOW, 0x610000],
        [OTHER, OTHER + 0x10000]])
    {
        assert.ok(h.back(from, to));
    }
    return { h, memory };
}

/**
 * What the program leaves, the first time with esp kept on the stack and then twice off it.
 *
 * @param {32 | 64} bits @param {string} leave @param {string} store
 * @param {number} target  what edi holds @param {object} cork
 * @param {boolean} [named]  the target's frame is named the thread's stack, as a fiber's is
 */
async function run(bits, leave, store, target, cork, named = false){
    /** @type {string[]} */
    const told = [];
    const { h, memory } = await machine(bits, cork, told);
    try
    {
        // mov esi, eight nops; mov ebp, esp; leave; store; mov esp, ebp; call ROUTINE; hlt
        const wide = bits === 64;
        const head = `${wide ? '48be9090909090909090' : 'be90909090'}${wide ? '48' : ''}89e5${leave
        }${store}${wide ? '48' : ''}89ece8`;
        const call = Buffer.alloc(4);
        call.writeInt32LE(ROUTINE - (CODE + head.length / 2 + 4));
        h.writePhysical(CODE, Buffer.concat([Buffer.from(head, 'hex'), call, Buffer.of(0xf4)]));
        /** @type {{ eip: number, address: number } | null} */
        let fault = null;
        h.onFault((/** @type {any} */ { eip, address })=>{
            fault = { eip, address };
            return true;
        });
        const seen = [];
        for (const edi of [STACK - 0x100, STACK - 0x100, target, target])
        {
            h.writePhysical(ROUTINE, Buffer.from(`${wide ? 'ffc0'.repeat(4) : '40'.repeat(8)}c3`,
                'hex'));
            fault = null;
            for (const [name, value] of /** @type {const} */ ([['eax', 0], ['edi', edi],
                ['esp', STACK], ['eip', CODE]]))
            {
                h.writeReg32(name, value);
            }
            if (h.cork())
            {
                h.cork().noteHot(CODE, 0);
                h.cork().noteHot(ROUTINE, 0);
                await h.cork().translatePending();
            }
            if (named && edi === target)
            {
                h.nameStack(target & ~0xffff, (target & ~0xffff) + 0x10000);
                h.writeReg32('esp', target);
            }
            h.runSlice(1000);
            seen.push({ fault, eax: h.readReg32('eax'), esp: h.readReg32('esp') });
        }
        const { retired = 0, stackLeft = 0 } = h.corkDiagnostics() ?? {};
        return { seen, translated: retired, stackLeft, told };
    }
    finally
    {
        memory.close();
    }
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const [how, cork] of /** @type {[string, object][]} */ ([
        ['flat', {}], ['by the frame table', { flatSpace: false }]]))
    {
        test(`a store through esp off its stack is seen, ${bits} bits, ${how}`, async()=>{
            const wrong = [];
            for (const [way, leave] of Object.entries(LEAVING))
            {
                for (const { name, past, ...store } of STORES)
                {
                    for (const [where, target] of /** @type {[string, number][]} */ ([
                        ['code', ROUTINE + (past ? bits / 8 : 0)],
                        ['a closed page', CLOSED + 0x100]]))
                    {
                        const interpreted = await run(bits, leave[bits], store[bits], target,
                            { translate: false });
                        const translated = await run(bits, leave[bits], store[bits], target, cork);
                        assert.equal(interpreted.seen[2].fault !== null, where !== 'code');
                        assert.ok(translated.translated > 0, `${name} into ${where}`);
                        if (JSON.stringify(translated.seen) !== JSON.stringify(interpreted.seen))
                        {
                            wrong.push(`${name} into ${where}, left ${way}: ${
                                JSON.stringify(translated.seen)}, interpreted ${
                                JSON.stringify(interpreted.seen)}`);
                        }
                    }
                }
            }
            assert.deepEqual(wrong, []);
        });
    }
}

test('a stack the host names is the thread\'s: esp there has no store tested, and one it does not'
    + ' has', async()=>{
    for (const bits of /** @type {const} */ ([32, 64]))
    {
        for (const named of [true, false])
        {
            const { seen, translated, stackLeft, told } = await run(bits,
                LEAVING['in the block'][bits], STORES[0][bits], OTHER + 0x8000, {}, named);
            assert.equal(seen[3].eax, bits === 64 ? 4 : 8);
            assert.ok(translated > 0);
            assert.equal(stackLeft, named ? 0 : 1, `${bits} bits, named ${named}`);
            assert.deepEqual(told, named ? [] : ['every store through esp is tested from now on:'
                + ` esp 0x808000 off its thread's stack, 0x5e0000..0x610000, at 0x${
                    (CODE + (bits === 64 ? 16 : 9)).toString(16)}`], 'said once, and where');
        }
    }
});

/**
 * Hot code, cold code that moves esp onto ROUTINE, and the hot code again: the interpreter runs
 * the cold code from inside wasm and hands over there. What ROUTINE then counts, and whether it
 * was the hot code that wrote over it.
 *
 * @param {32 | 64} bits @param {object} cork
 */
async function coldMove(bits, cork){
    const [WORDS, COLD, HOT] = [OTHER, CODE + 0x8000, CODE];
    const long = bits === 64;
    const u32 = (/** @type {number} */ value)=>[...new Uint8Array(Int32Array.of(value).buffer)];
    const { h, memory } = await machine(bits, cork);
    try
    {
        // L: push esi; pop edx; dec ecx; jz out; test cx, 0xfff; jnz L; jmp [WORDS]
        const loop = [0x56, 0x5a, 0xff, 0xc9, 0x74, 0x0e, 0x66, 0xf7, 0xc1, 0xff, 0x0f, 0x75, 0xf3,
            ...long ? [0xff, 0x24, 0x25] : [0x90, 0xff, 0x25], ...u32(WORDS)];
        // out: mov esp, STACK; xor eax, eax; call ROUTINE; hlt
        const out = [0xbc, ...u32(STACK), 0x31, 0xc0, 0xe8,
            ...u32(ROUTINE - (HOT + loop.length + 12)), 0xf4];
        assert.equal(loop.length, 6 + loop[5]);
        h.writePhysical(HOT, Uint8Array.from([...loop, ...out]));
        // cmp ecx, 0x1000; ja L; mov esp, [WORDS + 8]; jmp L: on the last lap, with no other
        // way out before ROUTINE is called.
        const cold = [0x81, 0xf9, ...u32(0x1000), 0x0f, 0x87, ...u32(HOT - COLD - 12),
            ...long ? [0x48] : [], 0x8b, 0x24, 0x25, ...u32(WORDS + 8)];
        h.writePhysical(COLD, Uint8Array.from([...cold,
            0xe9, ...u32(HOT - COLD - cold.length - 5)]));
        h.writePhysical(WORDS, new Uint8Array(BigUint64Array.of(BigInt(COLD),
            BigInt(ROUTINE + bits / 8)).buffer));
        h.writePhysical(ROUTINE, Buffer.from(`${long ? 'ffc0'.repeat(4) : '40'.repeat(8)}c3`,
            'hex'));
        const seen = [];
        // ROUTINE runs before it is written over, and is translated.
        for (const [eip, ecx] of [[HOT, 1], [HOT, 0x40000]])
        {
            for (const [name, value] of /** @type {const} */ ([['ecx', ecx], ['esp', STACK],
                ['esi', 0x90909090 | 0], ['eip', eip]]))
            {
                h.writeReg32(name, value);
            }
            h.cork()?.noteHot(HOT, 0, 256);
            h.cork()?.noteHot(ROUTINE, 0, 256);
            await h.cork()?.translatePending();
            for (let slices = 0; slices < 100 && (slices === 0 || !h.halted()); slices++)
            {
                h.runSlice(1e6);
            }
            seen.push([h.readReg32('eax'), h.readReg32('ecx')]);
        }
        const { stackLeft = 0, exits } = h.corkDiagnostics() ?? {};
        return { seen, stackLeft, handed: exits?.interpreted };
    }
    finally
    {
        memory.close();
    }
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`cold code run between two hot turns moves esp onto code: ${bits} bits`, async()=>{
        const interpreted = await coldMove(bits, { translate: false });
        const translated = await coldMove(bits, { wasmInterpreterAfter: 0, hotThreshold: 128 });
        assert.notDeepEqual(interpreted.seen[1], interpreted.seen[0], 'the routine is changed');
        assert.deepEqual(translated.seen, interpreted.seen);
        assert.ok(translated.stackLeft === 1 && translated.handed > 0, 'by way of the host');
    });
}

test('a frame of more than 64 KiB is let go on the stack, and no store is tested for it',
    async()=>{
        for (const bits of /** @type {const} */ ([32, 64]))
        {
            const { seen, translated, stackLeft } = await run(bits, LEAVING['off ebp'][bits],
                STORES[0][bits], STACK - 0x18000, {});
            assert.equal(seen[3].eax, bits === 64 ? 4 : 8);
            assert.ok(translated > 0);
            assert.equal(stackLeft, 0);
        }
    });
