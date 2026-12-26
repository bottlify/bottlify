/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bytesPerCall } from '../../../../tools/fixtures/allocation.mjs';
import { random } from '../testing/sequences.js';
import { Body, EMPTY, ModuleBuilder } from '../wasm/encoder.js';
import { ValType } from '../wasm/types.js';
import { I32 } from './flags.js';
import { buildHelpersModule } from './helpers.js';
import { LIBM, LIBM_BYTES, SLOTTED, mathImports, slottedMath } from './math-imports.js';
import { ownLayout } from '../runtime/layout.js';
import { MATH_SLOT_AT } from '../runtime/state-places.js';

/** What each kind is, by the operation it is named for. @type {Record<string, (x: number, y: number) => number>} */
const MEANT = {
    cisin: x=>Math.sin(x), cicos: x=>Math.cos(x), citan: x=>Math.tan(x), ciatan: x=>Math.atan(x),
    ciasin: x=>Math.asin(x), ciacos: x=>Math.acos(x), cilog: x=>Math.log(x),
    cilog10: x=>Math.log10(x), ciexp: x=>Math.exp(x), cipow: (x, y)=>y ** x,
};
const libm = /** @type {(kind: number, x: number, y: number) => number} */ (
    /** @type {unknown} */ (mathImports().libm));

test('libm answers each kind as the function it is named for', ()=>{
    const next = random(0x11b);
    const values = [0, -0, 1, -1, 0.5, 2, Infinity, -Infinity, NaN, 1e300, 5e-324, Math.PI, -745.2,
        ...Array.from({ length: 2000 }, ()=>(next() - 0.5) * 2 ** Math.floor(next() * 80 - 40))];
    LIBM.forEach((name, kind)=>values.forEach((x, i)=>{
        const y = values[(i * 7 + 3) % values.length];
        assert.ok(Object.is(libm(kind, x, y), MEANT[name](x, y)), `${name}(${x}, ${y})`);
    }));
});

test('libm\'s bytes are the module that calls Math by kind', t=>{
    const m = new ModuleBuilder();
    const { i32, f64 } = ValType;
    const maths = Object.keys(MEANT).map(name=>name.slice(2));
    const imports = maths.map(name=>m.importFunction('Math', name,
        m.type({ params: name === 'pow' ? [f64, f64] : [f64], results: [f64] })));
    const b = new Body();
    for (let kind = 0; kind <= imports.length; kind++)
    {
        b.block(EMPTY);
    }
    b.localGet(0).brTable(imports.map((_, kind)=>kind), imports.length);
    for (let kind = 0; kind < imports.length; kind++)
    {
        b.end();
        if (maths[kind] === 'pow')
        {
            b.localGet(2);
        }
        b.localGet(1).call(imports[kind]).return();
    }
    b.end().unreachable();
    m.function(m.type({ params: [i32, f64, f64], results: [f64] }), [], b, { exportAs: 'libm' });
    const made = Buffer.from(m.toBytes()).toString('base64');
    t.diagnostic(made);
    assert.equal(LIBM_BYTES, made);
});

test('a call of libm from wasm makes no garbage', async t=>{
    const m = new ModuleBuilder();
    const { i32, f64 } = ValType;
    const imported = m.importFunction('env', 'libm', m.type({ params: [i32, f64, f64],
        results: [f64] }));
    const b = new Body();
    b.loop(EMPTY).localGet(0).localGet(1).localGet(2).call(imported).drop()
        .localGet(3).i32const(1).op(I32.sub).localTee(3).brIf(0).end();
    m.function(m.type({ params: [i32, f64, f64, i32], results: [] }), [], b, { exportAs: 'calls' });
    const { calls } = /** @type {any} */ (new WebAssembly.Instance(new WebAssembly.Module(
        /** @type {Uint8Array<ArrayBuffer>} */ (m.toBytes())), { env: { libm } }).exports);
    for (const [kind, name] of LIBM.entries())
    {
        const bytes = await bytesPerCall(()=>calls(kind, 0.3, 0.7, 1000), { calls: 50 });
        t.diagnostic(`${name}: ${bytes / 1000} bytes a call`);
        // V8 calls `Math.log10` as any JS function, its double in and out made anew.
        assert.ok(bytes / 1000 < (name === 'cilog10' ? 48 : 1), `${name}: ${bytes / 1000} bytes`);
    }
});

for (const address of /** @type {const} */ (['i32', 'i64']))
{
    test(`a logarithm by way of the state page is Math's to the bit, and makes no garbage (${
        address} memory)`, async t=>{
        const wide = address === 'i64';
        const layout = ownLayout({ ramSize: 1 << 20, ...wide ? { address, entryBytes: 8,
            ramBase: 0, stateAt: 0x10000 } : {} });
        const at = layout.regs + MATH_SLOT_AT;
        const pages = Math.ceil((at + 8) / 0x10000);
        const memory = new WebAssembly.Memory(/** @type {any} */ (wide
            ? { initial: BigInt(pages), maximum: BigInt(pages), address, shared: true }
            : { initial: pages, maximum: pages, shared: true }));
        const view = new DataView(memory.buffer);
        const slotted = /** @type {any} */ (new WebAssembly.Instance(new WebAssembly.Module(
            /** @type {Uint8Array<ArrayBuffer>} */ (buildHelpersModule(layout, { shared: true,
                maxPages: pages }, null, true))),
        { env: { memory }, math: slottedMath(()=>view, at) }).exports);
        const plain = /** @type {any} */ (mathImports());
        const next = random(7);
        const bits = new DataView(new ArrayBuffer(8));
        const values = [0, -0, 1, -1, 2, 0.5, Infinity, -Infinity, NaN, 5e-324, -5e-324, 1e308,
            ...Array.from({ length: 3000 }, ()=>{
                bits.setUint32(0, next() * 2 ** 32);
                bits.setUint32(4, next() * 2 ** 32);
                return bits.getFloat64(0);
            })];
        for (const name of SLOTTED)
        {
            for (const x of values)
            {
                assert.ok(Object.is(slotted[name](x), plain[name](x)), `${name}(${x})`);
            }
            const m = new ModuleBuilder();
            const { i32, f64 } = ValType;
            const imported = m.importFunction('env', name, m.type({ params: [f64],
                results: [f64] }));
            const b = new Body();
            b.loop(EMPTY).localGet(0).call(imported).drop()
                .localGet(1).i32const(1).op(I32.sub).localTee(1).brIf(0).end();
            m.function(m.type({ params: [f64, i32], results: [] }), [], b, { exportAs: 'calls' });
            const { calls } = /** @type {any} */ (new WebAssembly.Instance(new WebAssembly.Module(
                /** @type {Uint8Array<ArrayBuffer>} */ (m.toBytes())), { env: slotted }).exports);
            const bytes = await bytesPerCall(()=>calls(0.3, 1000), { calls: 50 });
            t.diagnostic(`${name}: ${bytes / 1000} bytes a call`);
            assert.ok(bytes / 1000 < 1, `${name}: ${bytes / 1000} bytes a call`);
        }
    });
}
