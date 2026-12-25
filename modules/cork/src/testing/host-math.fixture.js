/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */
/**
 * `fpatan` over a host whose `Math.atan2` loses the sign of a result that underflows, as Chrome
 * 159's does, on each tier: `host-math.test.js` runs this in a process of its own, where the
 * stand-in is in place before cork is loaded.
 */

import assert from 'node:assert/strict';

const hosts = Math.atan2;
Math.atan2 = (y, x)=>{
    const answer = hosts(y, x);
    return answer === 0 && y !== 0 ? 0 : answer;
};
const { placeTestWorkspace } = await import('./workspace.fixture.js');
await placeTestWorkspace();
const { atan2, signedAtan2 } = await import('../host-math.js');
const { blockState, interpret } = await import('../interp.js');
const { WASM_INTERPRETER_AREA, WASM_INTERPRETER_STATICS_AT, WasmExit, createWasmInterpreter }
    = await import('../interp-wasm.js');
const { ownLayout, pagesFor, tablesSize } = await import('../runtime/layout.js');
const { createPageTable } = await import('../runtime/pages.js');
const { createTestMachine } = await import('./machine.js');
const { CODE_AT, placed } = await import('./nan-cases.js');
const { doubleBits, outcomeOf, placeCase } = await import('./x86-corpus.js');

const RAM = 2 << 20;
/** ST(1), ST(0) and the processor's ST(1), the first six as a real one answered. */
const CASES = [[-5e-324, 3, -0], [-5e-324, 1024, -0], [-5e-324, 1e10, -0],
    [-5e-324, 4294967297, -0], [-5e-324, 1e300, -0], [-5e-324, 1.7976931348623157e308, -0],
    [-1e-300, 1e300, -0], [5e-324, 3, 0], [-0, 3, -0], [0, 3, 0], [-1, Infinity, -0],
    [-0, -3, -Math.PI], [5e-324, 1, 5e-324], [-1.5, 3, hosts(-1.5, 3)]];
const cases = CASES.map(([y, x])=>placed(/** @type {any} */ ({ name: `${y}, ${x}`,
    code: [0xd9, 0xf3], st: [doubleBits(x), doubleBits(y)] })));

/** @param {DataView} view @param {any} layout @param {number} n */
function judge(view, layout, n){
    const { x87 } = outcomeOf(view, layout, { fault: null, halted: true });
    const [y, x, want] = CASES[n];
    assert.equal(x87.bits[x87.top], doubleBits(want), `fpatan of ${y} and ${x}`);
}

assert.ok(Object.is(Math.atan2(-5e-324, 3), 0));
assert.notEqual(atan2, Math.atan2);
assert.equal(signedAtan2(hosts), hosts);
for (const [y, x, want] of CASES)
{
    assert.ok(Object.is(atan2(y, x), want), `${y}, ${x}`);
}
assert.ok(Number.isNaN(atan2(NaN, 1)) && Number.isNaN(atan2(1, NaN)));

const layout = ownLayout({ ramSize: RAM, hashSlots: 1 << 16 });
const area = layout.tables + tablesSize(layout);
const pages = pagesFor(layout, tablesSize(layout) + WASM_INTERPRETER_AREA);
const memory = new WebAssembly.Memory({ initial: pages, maximum: pages });
createPageTable(memory, layout);
const view = new DataView(memory.buffer);
const tier = createWasmInterpreter({ memory, layout, statics: WASM_INTERPRETER_STATICS_AT,
    area, hotThreshold: 2, trapPort: 0xb077, parkBase: 0x100000, precise: true });
assert.ok(tier);
cases.forEach((one, n)=>{
    placeCase(view, layout, one);
    const state = blockState({ memory, layout });
    interpret(state, 2);
    state.syncOut();
    judge(view, layout, n);
    placeCase(view, layout, one);
    assert.equal(tier.run(2), WasmExit.HALT);
    judge(view, layout, n);
    for (const precise of [true, false])
    {
        const m = createTestMachine({ ramSize: RAM, precise });
        const there = new DataView(m.memory.buffer);
        placeCase(there, m.layout, one);
        assert.equal(m.runProgram(CODE_AT, { budget: 100 }).kind, 3);
        judge(there, m.layout, n);
    }
});
console.log('every tier');
