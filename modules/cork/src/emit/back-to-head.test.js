/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A loop entered in its middle runs in its blocks' copies to the loop's head, where the region's
 * own function is called past the entry table (`rejoinAt`). The head is compiled for one x87
 * top: a way out of the copy that brings another is no entry of it, whichever way it is.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blockState, interpret } from '../interp.js';
import { blockState64, interpret64 } from '../interp64.js';
import { createCorkRuntime } from '../runtime/cork-runtime.js';
import { memoryTranslationStore } from '../runtime/cache.js';
import { ownLayout, pagesFor, tablesSize } from '../runtime/layout.js';

const [CODE, FAR, PUSHES, DATA, HLT] = [0x1000, 0x1100, 0x1200, 0x2000, 0xf4];
/** @param {number} a */
const at = a=>[a & 255, a >> 8 & 255, 0, 0];

/** A jump back to H, its distance filled in by `loop`. */
const BACK = -1;

/**
 * Each calls `FAR`, never translated, so its return enters the loop past its head. As bytes, long
 * mode's `dec`, whose short form is a prefix there, and its absolute addresses longer.
 *
 * @type {Record<string, (long: boolean) => number[]>}
 */
const PROGRAMS = {
    'a jump with a value more on the stack': long=>loop(long, [
        0x83, 0xf9, 5, 0x75, BACK, // cmp ecx, 5; jne H
        0xd9, 0xe8]), // fld1
    'a callee that left a value, before an inner loop': long=>loop(long, [
        ...absolute(long, [0xff, 0x15], DATA + 24), // call PUSHES
        0xff, 0xce, 0x79, 0xfc, 0xbe, 2, 0, 0, 0]), // I: dec esi; jns I; mov esi, 2
};
/** An instruction of an absolute operand. @param {boolean} long @param {number[]} form @param {number} a */
const absolute = (long, [op, modrm], a)=>(long ? [op, modrm - 1, 0x25, ...at(a)]
    : [op, modrm, ...at(a)]);

/**
 * H: dec ecx; jz done; call FAR; the body; jmp H; done: fst dword [DATA]; hlt
 *
 * @param {boolean} long @param {number[]} body @param {number[]} [end]  for the `fst`
 */
function loop(long, body, end = absolute(long, [0xd9, 0x15], DATA)){
    const call = absolute(long, [0xff, 0x15], DATA + 16);
    const code = [0xff, 0xc9, 0x74, call.length + body.length + 2, ...call, ...body, 0xeb, BACK];
    return [...code.map((byte, k)=>(byte === BACK ? 255 - k : byte)),
        ...end, HLT];
}

/**
 * What a program leaves, run from CODE with seven registers held.
 *
 * @param {boolean} long @param {number[]} code
 * @param {boolean} translated  else on the interpreter alone
 * @param {{ first?: number, store?: any }} [how]  the x87 top it begins at, and where its
 *     translations are kept
 */
async function leaves(long, code, translated, { first = 0, store } = {}){
    const layout = ownLayout({ ramSize: 1 << 20, hashSlots: 1 << 16, bits: long ? 64 : 32 });
    const memory = new WebAssembly.Memory({ initial: pagesFor(layout, tablesSize(layout)) });
    const view = new DataView(memory.buffer);
    const ram = new Uint8Array(memory.buffer, layout.ramBase);
    ram.set(code, CODE);
    ram.set([0xff, 0xc2, 0xc3], FAR); // inc edx; ret
    // cmp ecx, 5; jne N; fld1; ret; N: ret
    ram.set([0x83, 0xf9, 5, 0x75, 3, 0xd9, 0xe8, 0xc3, 0xc3], PUSHES);
    view.setUint32(layout.ramBase + DATA + 16, FAR, true);
    view.setUint32(layout.ramBase + DATA + 24, PUSHES, true);
    view.setUint8(layout.x87Empty, 0x80);
    view.setUint8(layout.x87Top, first);
    view.setUint16(layout.x87Control, 0x37f, true);
    for (let k = 0; k < 7; k++)
    {
        view.setFloat64(layout.x87 + k * 16, 10 + k, true);
    }
    const register = (/** @type {number} */ n)=>layout.regs + (long ? 8 : 4) * n;
    view.setUint32(register(1), 12, true);
    view.setUint32(register(4), 0x80000, true);
    view.setUint32(layout.eip, CODE, true);
    const eip = ()=>view.getUint32(layout.eip, true);
    const top = ()=>view.getUint8(layout.x87Top);
    const runtime = createCorkRuntime({ memory, layout, read: address=>ram[address],
        config: { callReturn: true, leafCalls: false, checkTransfers: true,
            ...store && { store, bundleId: 'test' } },
        imports: { trap: ()=>0, rdtsc: ()=>0 } });
    if (translated)
    {
        // The same regions at another top beside them, in the module: no answer to which jumped.
        runtime.noteHot(CODE, first + 2 & 7);
        runtime.noteHot(CODE, first);
        runtime.noteHot(PUSHES, 0);
        for (let turns = 0; turns < 8; turns++)
        {
            await runtime.translatePending();
            await new Promise(resolve=>setTimeout(resolve, 0));
        }
    }
    const state = /** @type {any} */ (long ? blockState64 : blockState)({ memory, layout });
    let entered = 0;
    for (let turn = 0; turn < 1000 && ram[eip()] !== HLT && ram[eip() - 1] !== HLT; turn++)
    {
        const entry = runtime.entryOf(eip(), top());
        if (entry >= 0)
        {
            entered += runtime.run(entry, 100_000).retired > 0 ? 1 : 0;
            continue;
        }
        state.syncIn();
        if (long)
        {
            interpret64(state, 1);
        }
        else
        {
            state.eip = eip();
            interpret(state, 1);
        }
        state.syncOut();
    }
    const { transferChecks: checks, cacheHits } = runtime.diagnostics();
    await runtime.flush?.();
    return { entered, checks, cacheHits, answer: {
        stored: view.getFloat32(layout.ramBase + DATA, true), top: top(),
        empty: view.getUint8(layout.x87Empty), ecx: view.getUint32(register(1), true),
        edx: view.getUint32(register(2), true) } };
}

for (const long of [false, true])
{
    for (const [what, code] of Object.entries(PROGRAMS))
    {
        test(`back to a loop's head by ${what}, ${long ? 64 : 32} bits`, async()=>{
            const { answer } = await leaves(long, code(long), false);
            assert.deepEqual(answer, { stored: 1, top: 7, empty: 0, ecx: 0, edx: 11 });
            const translated = await leaves(long, code(long), true);
            assert.ok(translated.entered > 5, 'the loop is entered in its middle, translated');
            assert.deepEqual(translated.answer, answer);
            assert.deepEqual(translated.checks?.first, []);
            assert.ok((translated.checks?.checked.back ?? 0) > 0, 'back past the entry table');
        });
    }
}

for (const long of [false, true])
{
    test(`back to the head of a loop with no x87, stored by a run at another top, ${long ? 64 : 32
    } bits`, async()=>{
        const store = memoryTranslationStore();
        const code = loop(long, [0x83, 0xf9, 5, 0x75, BACK], []); // cmp ecx, 5; jne H
        for (const first of [3, 6])
        {
            const { answer } = await leaves(long, code, false, { first });
            const { answer: found, checks, cacheHits } = await leaves(long, code, true,
                { first, store });
            assert.deepEqual(found, answer);
            assert.deepEqual(checks?.first, []);
            assert.ok((checks?.checked.back ?? 0) > 0, 'back past the entry table');
            assert.equal((cacheHits ?? 0) > 0, first === 6, 'the second of what the first stored');
        }
    });
}
