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
import { LIBM, LIBM_BYTES, mathImports } from './math-imports.js';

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
