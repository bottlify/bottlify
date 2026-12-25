/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The ways cork runs a corpus case, each `one=>Ran` for `judgeAll`: translated code in a machine
 * of its own, and the interpreter in wasm. The suites under node and the page a browser opens
 * (`tools/run/webkit-probe/x86-corpus.mjs`) take the same ones.
 */

import { Fault, Unsupported, blockState, interpret } from '../interp.js';
import { WASM_INTERPRETER_AREA, WASM_INTERPRETER_STATICS_AT, WasmExit, createWasmInterpreter }
    from '../interp-wasm.js';
import { ENTERED_NOW, flatLayout, mmuAt, ownLayout, pagesFor, tablesSize, usedAt, usedSlot }
    from '../runtime/layout.js';
import { createPageTable } from '../runtime/pages.js';
import { createTestMachine } from './machine.js';
import { CORPUS_LAYOUT, outcomeOf, placeCase } from './x86-corpus.js';

/** @typedef {import('./x86-corpus.js').X86Case} X86Case */
/** @typedef {import('./x86-corpus.js').Ran} Ran */

/** Where a placed machine's process's range lies: past its RAM, and what lies between. */
const RANGE_AT = 4 << 20;
/** Where its RAM's frames lie in one run: past the range. */
const RUN_AT = 32 << 20;
const RAM = 2 << 20;

/**
 * The machine a case runs in. precise: as exact as the processor, on unless asked for a game's;
 * memories: so many, taken in turn, an `again` good until its own is; the rest as
 * `testTranslatedCorpus` says.
 * @typedef {{ executor?: number, shared?: boolean, growing?: boolean, atomic?: boolean,
 *     placed?: boolean, flat?: boolean, precise?: boolean, memories?: number }} Where
 */

/**
 * Translated code, each case in a machine of its own. Where one call of one region was the whole
 * run, `again` calls it so many times more, each from the state it started in, and answers the
 * first call that left other bytes: an engine compiles a function better as it runs.
 * @param {Where} [where]
 * @returns {(one: X86Case) => Ran & { again?: (calls: number) => Changed | null }}
 */
export function translatedTier({ executor = 0, shared = false, growing = false, atomic = false,
    flat = false, placed = flat, precise = true, memories = 0 } = {})
{
    /** @type {WebAssembly.Memory[]} */
    const taken = [];
    let next = 0;
    return one=>{
        const slot = memories > 0 ? next++ % memories : -1;
        const m = createTestMachine({ ramSize: growing ? 64 << 20 : RAM, precise,
            memory: taken[slot],
            executor, shared, atomic, processors: shared ? Math.max(2, executor + 1) : 1,
            ...placed ? { rangeAt: RANGE_AT } : {}, ...flat ? { runAt: RUN_AT } : {},
            ...growing ? { hashSlots: 1 << 12, growing: { tablesAt: 2 << 20, floor: 8 << 20 } }
                : {} });
        if (slot >= 0)
        {
            taken[slot] = m.memory;
        }
        const view = new DataView(m.memory.buffer);
        if (placed)
        {
            // Where code made for the range at 0 reaches it unmoved - the state, the
            // page flags below the case's code, the first frames' entries - all ones:
            // a field wrong, a page closed, a frame elsewhere.
            const bytes = new Uint8Array(m.memory.buffer);
            bytes.fill(0xff, 0, CORPUS_LAYOUT.CODE_AT);
            const frames = mmuAt(m.layout) - RANGE_AT;
            bytes.fill(0xff, frames, frames + 4096);
        }
        // The state where the machine keeps it, the case's bytes in its run.
        const judged = flatLayout(m.layout);
        placeCase(view, judged, one);
        const kept = placed || growing || executor > 0 ? null : spansOf(m.memory.buffer, m.layout);
        const exit = m.runProgram(CORPUS_LAYOUT.CODE_AT, { budget: BUDGET });
        // The region entered marks itself where the process's range is.
        if (placed && exit.kind !== -2 && exit.kind !== -1
            && view.getUint8(usedAt(m.layout) + usedSlot(CORPUS_LAYOUT.CODE_AT)) !== ENTERED_NOW)
        {
            throw new Error(`${one.name}: not entered, marked where the range lies`);
        }
        if (exit.kind === -2 || exit.kind === -1)
        {
            if (exit.unsupported.size > 0)
            {
                return { leftOut: exit.unsupported };
            }
            // Nothing left out: the decoder refused the instruction itself.
            return { unsupported: 'a refused encoding', eip: exit.eip,
                outcome: outcomeOf(view, judged, { fault: null, halted: false }) };
        }
        const { only } = exit;
        // Taken before the outcome is read, which folds the lazy flags into EFLAGS.
        const again = only && kept ? againOf(kept, only, exit,
            end=>outcomeOf(view, judged, end)) : undefined;
        return { outcome: outcomeOf(view, judged, endOf(exit)), ...again ? { again } : {} };
    };
}

const BUDGET = 100_000;
/** The page a machine keeps its state in. */
const STATE_BYTES = 4096;

/** @param {{ kind: number, vector: number, eip: number }} exit */
const endOf = ({ kind, vector, eip })=>
    ({ fault: kind === 4 ? { vector, eip } : null, halted: kind === 3 });

/** What a case reads and writes, a machine's state and the case's buffer, as words.
 * @param {ArrayBuffer} buffer @param {{ ramBase: number }} layout */
function spansOf(buffer, { ramBase }){
    const { DATA_AT, DATA_SIZE } = CORPUS_LAYOUT;
    return [[0, STATE_BYTES], [ramBase + DATA_AT, DATA_SIZE]].map(([at, bytes])=>{
        const live = new Uint32Array(buffer, at, bytes / 4);
        return { live, start: live.slice() };
    });
}

/**
 * @typedef {{ call: number, outcome: import('./x86-corpus.js').Outcome }} Changed
 *     the call, from 1, that left something else than the run before them, and what
 */

/**
 * @param {ReturnType<typeof spansOf>} spans
 * @param {{ run: (eip: number, budget: number) => { kind: number, vector: number } }} region
 * @param {{ kind: number, vector: number, eip: number }} exit  the first run's
 * @param {(end: { fault: { vector: number, eip: number } | null, halted: boolean }) =>
 *     import('./x86-corpus.js').Outcome} outcome
 */
function againOf(spans, region, exit, outcome){
    const first = spans.map(({ live })=>live.slice());
    /** Whether a span holds what it did after the first run. @param {number} n */
    const same = n=>{
        const { live } = spans[n];
        const was = first[n];
        for (let k = 0; k < was.length; k++)
        {
            if (live[k] !== was[k])
            {
                return false;
            }
        }
        return true;
    };
    return (/** @type {number} */ calls)=>{
        for (let call = 1; call <= calls; call++)
        {
            spans[0].live.set(spans[0].start);
            spans[1].live.set(spans[1].start);
            const { kind, vector } = region.run(CORPUS_LAYOUT.CODE_AT, BUDGET);
            if (kind !== exit.kind || vector !== exit.vector || !same(0) || !same(1))
            {
                return { call, outcome: outcome(endOf({ kind, vector, eip: exit.eip })) };
            }
        }
        return null;
    };
}

/**
 * The interpreter in wasm over cork's own layout, the JavaScript interpreter taking every
 * instruction the tier leaves, as the cork host runs them, the tier `precise`.
 *
 * @returns {{ run: (one: X86Case) => Ran, counts: { byTier: number, byJs: number } }}
 */
export function wasmTier(){
    const layout = ownLayout({ ramSize: RAM, hashSlots: 1 << 16 });
    const area = layout.tables + tablesSize(layout);
    const pages = pagesFor(layout, tablesSize(layout) + WASM_INTERPRETER_AREA);
    const memory = new WebAssembly.Memory({ initial: pages, maximum: pages });
    createPageTable(memory, layout);
    const bytes = new Uint8Array(memory.buffer);
    const view = new DataView(memory.buffer);
    const tier = createWasmInterpreter({ memory, layout,
        statics: WASM_INTERPRETER_STATICS_AT, area, hotThreshold: 2,
        trapPort: 0xb077, parkBase: 0x100000, precise: true });
    if (!tier)
    {
        throw new Error('the interpreter in wasm is not to be had here');
    }
    const counts = { byTier: 0, byJs: 0 };
    return { counts, run: one=>{
        // The state block and RAM as a fresh machine has them; the tier's own
        // page below RAM and the tables' flags stay.
        bytes.fill(0, 0, 512);
        bytes.fill(0, layout.ramBase, layout.ramBase + RAM);
        bytes.fill(0, area, area + WASM_INTERPRETER_AREA);
        placeCase(view, layout, one);
        const state = blockState({ memory, layout });
        /** @type {{ vector: number, eip: number } | null} */
        let fault = null;
        let halted = false;
        let left = BUDGET;
        try
        {
            while (left > 0 && !halted)
            {
                const code = tier.run(Math.min(left, 10_000));
                left -= tier.retired();
                counts.byTier += tier.retired();
                if (code === WasmExit.HALT)
                {
                    halted = true;
                }
                else if (code === WasmExit.FAULT)
                {
                    fault = { vector: tier.exitValue(), eip: view.getUint32(layout.eip, true) };
                    break;
                }
                else if (code === WasmExit.UNSUPPORTED)
                {
                    state.syncIn();
                    state.eip = view.getUint32(layout.eip, true);
                    state.halted = false;
                    const ran = interpret(state, 1);
                    left -= Math.max(ran, 1);
                    counts.byJs += ran;
                    state.trapped.length = 0;
                    state.syncOut();
                    halted = state.halted;
                }
            }
        }
        catch (e){
            if (e instanceof Unsupported)
            {
                state.syncOut();
                return { unsupported: e.op, eip: e.eip ?? -1,
                    outcome: outcomeOf(view, layout, { fault: null, halted: false }) };
            }
            if (!(e instanceof Fault))
            {
                throw e;
            }
            state.syncOut();
            fault = { vector: e.vector, eip: e.eip >>> 0 };
        }
        return { outcome: outcomeOf(view, layout, { fault, halted }) };
    } };
}
