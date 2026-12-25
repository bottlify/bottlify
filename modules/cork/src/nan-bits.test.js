/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A NaN's bits through each tier (`testing/nan-cases.js`). Every tier is a test of its own, and
 * each case is run once: JavaScriptCore loses them only while the code is cold, so there each
 * is to be run alone, in a process of its own.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { blockState, interpret } from './interp.js';
import { WASM_INTERPRETER_AREA, WASM_INTERPRETER_STATICS_AT, WasmExit, createWasmInterpreter }
    from './interp-wasm.js';
import { ownLayout, pagesFor, tablesSize } from './runtime/layout.js';
import { createPageTable } from './runtime/pages.js';
import { createTestMachine } from './testing/machine.js';
import { CODE_AT, differs, placed, sseCases, x87Cases } from './testing/nan-cases.js';
import { placeCase } from './testing/x86-corpus.js';

const RAM = 2 << 20;

/** @param {import('./testing/nan-cases.js').NanCase[]} cases */
function byModel(cases){
    const layout = ownLayout({ ramSize: RAM, hashSlots: 1 << 16 });
    const pages = pagesFor(layout, tablesSize(layout));
    const memory = new WebAssembly.Memory({ initial: pages, maximum: pages });
    createPageTable(memory, layout);
    const view = new DataView(memory.buffer);
    return cases.map(one=>{
        placeCase(view, layout, placed(one));
        const state = blockState({ memory, layout });
        interpret(state, 16);
        state.syncOut();
        assert.ok(state.halted, one.name);
        return differs(one, view, layout);
    }).filter(Boolean);
}

/** @param {import('./testing/nan-cases.js').NanCase[]} cases */
function byWasmTier(cases){
    const layout = ownLayout({ ramSize: RAM, hashSlots: 1 << 16 });
    const area = layout.tables + tablesSize(layout);
    const pages = pagesFor(layout, tablesSize(layout) + WASM_INTERPRETER_AREA);
    const memory = new WebAssembly.Memory({ initial: pages, maximum: pages });
    createPageTable(memory, layout);
    const view = new DataView(memory.buffer);
    const tier = createWasmInterpreter({ memory, layout, statics: WASM_INTERPRETER_STATICS_AT,
        area, hotThreshold: 2, trapPort: 0xb077, parkBase: 0x100000, precise: true });
    assert.ok(tier);
    return cases.map(one=>{
        placeCase(view, layout, placed(one));
        assert.equal(tier.run(16), WasmExit.HALT, one.name);
        return differs(one, view, layout);
    }).filter(Boolean);
}

/** @param {import('./testing/nan-cases.js').NanCase[]} cases @param {boolean} precise */
function byTranslated(cases, precise){
    return cases.map(one=>{
        const m = createTestMachine({ ramSize: RAM, precise });
        const view = new DataView(m.memory.buffer);
        placeCase(view, m.layout, placed(one));
        assert.equal(m.runProgram(CODE_AT, { budget: 100 }).kind, 3, one.name);
        return differs(one, view, m.layout);
    }).filter(Boolean);
}

test('the model\'s x87 keeps a NaN\'s bits', ()=>{
    assert.deepEqual(byModel(x87Cases()), []);
});

test('an SSE conversion of the model keeps a NaN\'s bits', ()=>{
    assert.deepEqual(byModel(sseCases()), []);
});

test('the wasm tier\'s x87 keeps a NaN\'s bits', ()=>{
    assert.deepEqual(byWasmTier(x87Cases().filter(one=>one.tier !== false)), []);
});

test('translated x87 keeps a NaN\'s bits', ()=>{
    assert.deepEqual(byTranslated(x87Cases(), true), []);
});

test('translated x87 as programs run it keeps a NaN\'s bits', ()=>{
    assert.deepEqual(byTranslated(x87Cases().filter(one=>!one.precise), false), []);
});

test('a translated SSE conversion keeps a NaN\'s bits', ()=>{
    assert.deepEqual(byTranslated(sseCases(), true), []);
});
