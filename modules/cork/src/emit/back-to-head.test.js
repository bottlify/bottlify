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
import { createCorkRuntime } from '../runtime/runtime.js';
import { ownLayout, pagesFor, tablesSize } from '../runtime/layout.js';

const [CODE, FAR, PUSHES, DATA, HLT] = [0x1000, 0x1100, 0x1200, 0x2000, 0xf4];
/** @param {number} a */
const at = a=>[a & 255, a >> 8 & 255, 0, 0];

/** Each calls `FAR`, never translated, so its return enters the loop past its head.
 * @type {Record<string, number[]>} */
const PROGRAMS = {
    // H: dec ecx; jz done; call [DATA+16]; cmp ecx, 5; jne H; fld1; jmp H;
    // done: fst dword [DATA]; hlt
    'a jump with a value more on the stack': [0x49, 0x0f, 0x84, 15, 0, 0, 0,
        0xff, 0x15, ...at(DATA + 16), 0x83, 0xf9, 5, 0x75, 0xee, 0xd9, 0xe8, 0xeb, 0xea,
        0xd9, 0x15, ...at(DATA), HLT],
    // H: dec ecx; jz done; call [DATA+16]; call [DATA+20]; I: dec esi; jns I; mov esi, 2;
    // jmp H; done: fst dword [DATA]; hlt
    'a callee that left a value, before an inner loop': [0x49, 0x0f, 0x84, 22, 0, 0, 0,
        0xff, 0x15, ...at(DATA + 16), 0xff, 0x15, ...at(DATA + 20), 0x4e, 0x79, 0xfd,
        0xbe, 2, 0, 0, 0, 0xeb, 0xe3, 0xd9, 0x15, ...at(DATA), HLT],
};

/**
 * What a program leaves, run from CODE with seven registers held.
 *
 * @param {number[]} code @param {boolean} translated  else on the interpreter alone
 */
async function leaves(code, translated){
    const layout = ownLayout({ ramSize: 1 << 20, hashSlots: 1 << 16 });
    const memory = new WebAssembly.Memory({ initial: pagesFor(layout, tablesSize(layout)) });
    const view = new DataView(memory.buffer);
    const ram = new Uint8Array(memory.buffer, layout.ramBase);
    ram.set(code, CODE);
    ram.set([0x42, 0xc3], FAR); // inc edx; ret
    // cmp ecx, 5; jne N; fld1; ret; N: ret
    ram.set([0x83, 0xf9, 5, 0x75, 3, 0xd9, 0xe8, 0xc3, 0xc3], PUSHES);
    ram.set([...at(FAR), ...at(PUSHES)], DATA + 16);
    view.setUint8(layout.x87Empty, 0x80);
    view.setUint16(layout.x87Control, 0x37f, true);
    for (let k = 0; k < 7; k++)
    {
        view.setFloat64(layout.x87 + k * 16, 10 + k, true);
    }
    const register = (/** @type {number} */ n)=>layout.regs + 4 * n;
    view.setUint32(register(1), 12, true);
    view.setUint32(register(4), 0x80000, true);
    view.setUint32(layout.eip, CODE, true);
    const eip = ()=>view.getUint32(layout.eip, true);
    const top = ()=>view.getUint8(layout.x87Top);
    const runtime = createCorkRuntime({ memory, layout, read: address=>ram[address],
        config: { callReturn: true, leafCalls: false }, imports: { trap: ()=>0, rdtsc: ()=>0 } });
    if (translated)
    {
        runtime.noteHot(CODE, 0);
        runtime.noteHot(PUSHES, 0);
        await runtime.translatePending();
    }
    const state = blockState({ memory, layout });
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
        state.eip = eip();
        interpret(state, 1);
        state.syncOut();
    }
    return { entered, answer: { stored: view.getFloat32(layout.ramBase + DATA, true), top: top(),
        empty: view.getUint8(layout.x87Empty), ecx: view.getUint32(register(1), true),
        edx: view.getUint32(register(2), true) } };
}

for (const [what, code] of Object.entries(PROGRAMS))
{
    test(`back to a loop's head by ${what}`, async()=>{
        const { answer } = await leaves(code, false);
        assert.deepEqual(answer, { stored: 1, top: 7, empty: 0, ecx: 0, edx: 11 });
        const translated = await leaves(code, true);
        assert.ok(translated.entered > 5, 'the loop is entered in its middle, translated');
        assert.deepEqual(translated.answer, answer);
    });
}
