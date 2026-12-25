/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Functions, and data between them, on pages the executors of one process share, for the gate
 * of stores into code (`executors-code.itest.js`): each function answers the number it holds,
 * which a store patches, so what a run of it answers says which bytes its translation is of.
 */

import { PAGE, executorBytes, executorLayout, ownLayout, pagesFor, tablesSize } from '../runtime/layout.js';
import { createCorkRuntime } from '../runtime/runtime.js';
import { sharedCodeBytes } from '../runtime/shared-code.js';

export const PAGES = 3;
/** Functions a page, each with a word of data after it, all in the page's one range of code but
 * the last, whose end lies on the next page. */
export const EACH = 7;
export const FUNCTIONS = PAGES * EACH;
const CODE = 0x100000;

/** Where a function starts: its number then lies on a word, which one store writes whole.
 * @param {number} i */
const startOf = i=>CODE + Math.floor(i / EACH) * 4096 + (i % EACH === EACH - 1 ? 4091
    : i % EACH * 128 + 3);

/** The process's memory with its functions written, and where its executors' parts lie.
 * @param {number} executors */
export function placeProgram(executors){
    const own = ownLayout({ ramSize: 4 << 20, hashSlots: 1 << 16, processors: executors });
    const first = pagesFor(own, tablesSize(own)) * PAGE;
    const each = Math.ceil(executorBytes(own) / PAGE) * PAGE;
    const at = first + (executors - 1) * each;
    const pages = Math.ceil((at + sharedCodeBytes(executors)) / PAGE);
    const memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });
    const ram = new Uint8Array(memory.buffer, own.ramBase);
    for (let i = 0; i < FUNCTIONS; i++)
    {
        // mov eax, number; hlt
        ram.set([0xb8, 0, 0, 0, 0, 0xf4], startOf(i));
    }
    return { memory, executors, first, each, at };
}

/** @typedef {ReturnType<typeof placeProgram>} Placed */

/**
 * Executor `index` of the process, on whichever thread asks.
 * @param {Placed} placed @param {number} index
 */
export function openExecutor({ memory, executors, first, each, at }, index){
    const own = ownLayout({ ramSize: 4 << 20, hashSlots: 1 << 16, processors: executors });
    const layout = index === 0 ? own : executorLayout(own, first + (index - 1) * each, index);
    const ram = new Uint8Array(memory.buffer, own.ramBase);
    const words = new Int32Array(memory.buffer, own.ramBase);
    const state = new DataView(memory.buffer);
    state.setUint8(layout.x87Empty, 0xff);
    state.setUint16(layout.x87Control, 0x37f, true);
    const runtime = createCorkRuntime({ memory, layout, read: address=>ram[address] ?? 0,
        // A page patched over and over is still translated: left to the interpreter, nothing
        // here would be judged.
        config: { sharedCode: { at, index }, volatileAfter: Infinity },
        imports: { trap: ()=>0, rdtsc: ()=>0 } });
    return {
        runtime,
        /** The number a function holds now. @param {number} i */
        numberOf: i=>words[startOf(i) + 1 >> 2],
        /** A store of a function's number, and what the finder does of it.
         * @param {number} i @param {number} value */
        patch(i, value){
            words[startOf(i) + 1 >> 2] = value;
            // Eight bytes, the four after it as they were: over the page's edge in the last one.
            runtime.codeWritten(startOf(i) + 1, 8);
        },
        /** A store into the data after a function. @param {number} i @param {number} value */
        data(i, value){
            words[startOf(i) + 61 >> 2] = value;
            runtime.codeWritten(startOf(i) + 61, 4);
        },
        /** What the other executors wrote, taken as at a slice's start. */
        look: ()=>runtime.takeCodeWrites(),
        /** Whether a function is translated here. @param {number} i */
        translated: i=>runtime.entryOf(startOf(i), 0) >= 0,
        /** The functions of one page, those not translated here. @param {number} page */
        async translate(page){
            for (let i = page * EACH; i < (page + 1) * EACH; i++)
            {
                runtime.noteHot(startOf(i), 0, 64);
            }
            await runtime.translatePending();
        },
        /** What a translated function answers. @param {number} i */
        run(i){
            state.setUint32(layout.eip, startOf(i), true);
            const exit = runtime.run(runtime.entryOf(startOf(i), 0), 100);
            return exit.kind === 'halt' ? state.getInt32(layout.regs, true) : exit.kind;
        },
    };
}

