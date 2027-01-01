/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCodeReckoning } from './code-reckoning.js';
import { createWasmInterpreter, loadInterpreter, WASM_INTERPRETER_AREA }
    from '../../../../../cork/src/interp-wasm.js';
import { ownLayout, pagesFor, tablesSize } from '../../../../../cork/src/runtime/layout.js';
import { random } from '../../../../../cork/src/testing/seeded-pieces.js';

await loadInterpreter({ bits: 32 });
const MIB = 2 ** 20;

/** The interpreter's own. */
function inRust(){
    const layout = ownLayout({ ramSize: 0x10000, hashSlots: 1 << 16 });
    const initial = pagesFor(layout, tablesSize(layout) + WASM_INTERPRETER_AREA);
    const tier = createWasmInterpreter({ memory: new WebAssembly.Memory({ initial,
        maximum: initial }), layout, area: layout.tables + tablesSize(layout), hotThreshold: 64,
    trapPort: 0x1234, parkBase: 0xffff0000 });
    assert.ok(tier);
    return tier.codeReckoning;
}

for (const [where, made] of /** @type {const} */ ([['Rust', inRust],
    ['JavaScript', createCodeReckoning]]))
{
    test(`a module's machine code grows from its first compiler's to both, in ${where}`, ()=>{
        const code = made();
        const born = code.made(100 * MIB, 3);
        assert.equal(code.held(3), 250 * 1024);
        assert.equal(code.held(28), 415 * 1024);
        assert.equal(code.held(500), 415 * 1024);
        code.gone(100 * MIB, born);
        assert.equal(code.held(500), 0);
    });
}

test('what the engine was seen to have for The Sims 2 on a Mac is never more than reckoned', ()=>{
    // Minutes in the house, 0.7 G instructions a second, and MB of machine code, some 45 of them
    // JavaScript's; 70 MiB of wasm stood all the while (jsc-made.md).
    const code = createCodeReckoning();
    code.made(70 * MIB, 0);
    for (const [minute, seen] of [[5, 269], [10, 291], [15, 330], [20, 330]])
    {
        const reckoned = code.held(minute * 60 * 700 / 8000 | 0) * 1024 / 1e6 + 45;
        assert.ok(reckoned >= seen && reckoned < 1.3 * seen, `${minute}: ${reckoned} for ${seen}`);
    }
});

test('the two reckon alike, whatever is made, collected and waited for', ()=>{
    for (const seed of [1, 2, 3])
    {
        const seeded = random(seed);
        const next = (/** @type {number} */ most)=>Math.floor(seeded() * most);
        const both = [inRust(), createCodeReckoning()];
        /** @type {[bytes: number, born: number][]} */
        const held = [];
        let step = next(40);
        for (let turn = 0; turn < 5000; turn++)
        {
            step += next(4) ? 0 : next(50) ? next(3) : next(200);
            if (next(3))
            {
                const bytes = 1 + next(200_000);
                const born = both.map(one=>one.made(bytes, step));
                assert.equal(born[0], born[1]);
                held.push([bytes, born[0]]);
            }
            else if (held.length > 0)
            {
                const [[bytes, born]] = held.splice(next(held.length), 1);
                both.forEach(one=>one.gone(bytes, born));
            }
            const [rust, script] = both.map(one=>one.held(step));
            assert.equal(rust, script, `turn ${turn}`);
        }
    }
});
