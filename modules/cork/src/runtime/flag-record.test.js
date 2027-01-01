/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Kind, eflagsOf } from '../emit/flags.js';
import { Round, Rounds, WASM_INTERPRETER_AREA, createWasmInterpreter, loadInterpreter }
    from '../interp-wasm.js';
import { ownLayout, pagesFor, tablesSize } from './layout.js';
import { random } from '../testing/seeded-pieces.js';

const RECORDS = 60_000;

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`a flag record is the same word by the interpreter and by the helper, ${bits} bits`,
        async()=>{
            await loadInterpreter({ bits });
            const layout = ownLayout({ ramSize: 0x10000, hashSlots: 1 << 16, bits });
            const initial = pagesFor(layout, tablesSize(layout) + WASM_INTERPRETER_AREA);
            const memory = new WebAssembly.Memory({ initial, maximum: initial });
            const tier = createWasmInterpreter({ memory, layout,
                area: layout.tables + tablesSize(layout), trapPort: 0x1234, hotThreshold: 64,
                parkBase: 0xffff0000 });
            assert.ok(tier);
            const { foldRecord } = tier.module();
            const view = new DataView(memory.buffer);
            const at = /** @type {number} */ (layout.flagRecord);
            const seeded = random(bits);
            const next = (/** @type {number} */ most)=>Math.floor(seeded() * most);
            const edges = [0, 1, 0x7f, 0x80, 0xff, 0x7fff, 0x8000, 0xffff, 0x7fffffff, 0x80000000,
                0xffffffff, 0x7f800000, 0x7fc00000, 0x3f800000, 0xbff00000, 0x7ff00000];
            const word = ()=>(next(3) ? edges[next(edges.length)] : next(2 ** 32));
            const width = bits / 8;
            for (let n = 0; n < RECORDS; n++)
            {
                const record = new DataView(new ArrayBuffer(32));
                const kind = next(Kind.FCMP + 1), size = next(bits === 64 ? 4 : 3);
                const code = kind * 4 + (kind === Kind.FCMP ? 2 + next(2) : size);
                record.setUint32(0, code, true);
                for (let field = 4; field < 32; field += 4)
                {
                    record.setUint32(field, word(), true);
                }
                // The carry in is 0 or 1, but of a double's compare in 32 bits.
                const carry = bits === 64 ? 4 : 16;
                kind === Kind.FCMP || record.setUint32(carry, next(2), true);
                // What is narrower than a field lies in it zero-extended.
                const mask = kind === Kind.FCMP || size > 1 ? 0xffffffff
                    : size === 0 ? 0xff : 0xffff;
                for (const field of bits === 64 ? [8, 16, 24] : [4, 8, 12])
                {
                    record.setUint32(field, record.getUint32(field, true) & mask, true);
                    width === 8 && size < 3 && kind !== Kind.FCMP
                        && record.setUint32(field + 4, 0, true);
                }
                const flags = next(2 ** 22);
                const put = ()=>{
                    new Uint8Array(memory.buffer, at, 32).set(new Uint8Array(record.buffer));
                    view.setUint32(layout.eflags, flags, true);
                };
                put();
                const wanted = eflagsOf(view, layout);
                put();
                foldRecord(at, layout.eflags);
                assert.equal(view.getUint32(layout.eflags, true) >>> 0, wanted,
                    `kind ${kind}, width ${code & 3}, ${[...new Uint8Array(record.buffer)]}`);
                assert.equal(view.getUint32(at, true), 0);
            }
        });

    test(`the rounds of a slice read the flags of a record a region left, ${bits} bits`,
        async()=>{
            await loadInterpreter({ bits });
            const layout = { ...ownLayout({ ramSize: 0x10000, hashSlots: 1 << 16, bits }) };
            const initial = pagesFor(layout, tablesSize(layout) + WASM_INTERPRETER_AREA);
            const memory = new WebAssembly.Memory({ initial, maximum: initial });
            const table = new WebAssembly.Table({ element: 'anyfunc', initial: 1 });
            const tier = createWasmInterpreter({ memory, layout,
                area: layout.tables + tablesSize(layout), trapPort: 0x1234, hotThreshold: 64,
                parkBase: 0xffff0000,
                table: ()=>table });
            const turns = tier?.turnsOf?.();
            assert.ok(turns);
            const view = new DataView(memory.buffer);
            // adc eax, 5; hlt
            new Uint8Array(memory.buffer, layout.ramBase + 0x1000).set([0x15, 5, 0, 0, 0, 0xf4]);
            view.setUint32(layout.eip, 0x1000, true);
            view.setUint32(layout.regs, 100, true);
            // A subtraction that borrowed: 1 - 2.
            const record = /** @type {number} */ (layout.flagRecord);
            view.setUint32(record, Kind.SUB * 4 + 2, true);
            const [res, a, b] = bits === 64 ? [8, 16, 24] : [4, 8, 12];
            [[res, 0xffffffff], [a, 1], [b, 2]].forEach(([field, value])=>
                view.setUint32(record + field, value, true));
            turns.words[Rounds.LEFT] = turns.words[Rounds.UNTIL] = 100;
            turns.words[Rounds.STRETCHES] = 10;
            assert.equal(turns.rounds(), Round.STOPPED, 'at the halt');
            assert.equal(view.getUint32(layout.regs, true), 106);
        });
}
