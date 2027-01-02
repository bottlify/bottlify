/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { declaration } from '../../modules/core/src/layers/graphics/d3d9-core/live/resources.mjs';
import { declarationEnd, elementsOfFvf, validateElements }
    from '../../modules/core/src/layers/graphics/d3d9/declaration.js';
import { commandSlot } from '../../modules/core/src/layers/graphics/d3d9/commands.js';
import { coreAlone } from '../lib/d3d9-core-alone.mjs';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));
const gpu = Object.fromEntries(WebAssembly.Module.imports(wasm).map(m=>
    [m.name, ()=>assert.fail('unexpected ' + m.name)]));
function fixture(){
    const core = /** @type {any} */ (coreAlone(wasm, gpu).exports);
    assert.equal(core.reset(640, 480), 0);
    /** @param {any} elements */
    const create = elements=>{
        const bytes = declaration(elements);
        assert.ok(bytes.length <= core.decl_capacity());
        new Uint8Array(core.memory.buffer, core.decl_input(), bytes.length).set(bytes);
        return core.create_declaration(22, bytes.length);
    };
    /** @param {any} id */
    const bind = id=>{
        const slot = commandSlot('SetVertexDeclaration');
        new Uint32Array(core.memory.buffer, core.input(), 3).set([slot, 12, id]);
        return core.replay(12);
    };
    return { core, create, bind };
}

test('Wine device empty declarations can be created, bound, unbound and released', ()=>{
    const { core, create, bind } = fixture();
    assert.equal(validateElements([]), 0);
    for (const elements of [[], [declarationEnd()]])
    {
        assert.equal(create(elements), 0);
        assert.equal(create(elements), -1);
        assert.equal(bind(22), 1);
        assert.equal(bind(0), 1);
        assert.equal(core.release_declaration(22), 0);
        assert.equal(bind(22), -1);
    }
});

test('D3D9 declaration validation agrees with JS for aliases, order and semantics', ()=>{
    const { core, create } = fixture();
    const p = { Stream: 0, Offset: 0, Type: 2, Method: 0, Usage: 0, UsageIndex: 0 };
    const n = { ...p, Usage: 3 };
    const many = Array.from({ length: 64 }, (_, UsageIndex)=>({ ...p, UsageIndex }));
    for (const elements of [
        [p, n], [{ ...p, Offset: 32 }, n], [p, { ...p, UsageIndex: 16 }],
        [p, { ...p, Usage: 13, UsageIndex: 255 }], many, [...many, n],
        [p, p], [p, { ...p, Stream: 1, Offset: 4 }], [{ ...p, Method: 7 }],
        [{ ...p, Type: 17 }], [{ ...p, Stream: 16 }], [{ ...p, Offset: 2 }],
        [{ ...p, Usage: 14 }], [{ ...p, Type: 16, Stream: 15, Method: 6 }],
    ])
    {
        const accepted = validateElements(elements) === 0;
        assert.equal(create(elements) === 0, accepted, JSON.stringify(elements));
        assert.equal(core.release_declaration(22), accepted ? 0 : -1);
    }
});

test('SetFVF shaders read every semantic from the offsets and types used by JS', ()=>{
    const { core } = fixture();
    let cases = 0;
    for (const pos of [2, 6, 8, 10, 12, 14, 0x4002])
    {
        for (const flags of [0, 0x10, 0xd0, 0x10f0, 0x80f0])
        {
            for (const tex of [0, 0x100, 0x30200, 0xe4e40800])
            {
                const fvf = (pos | flags | tex) >>> 0;
                /** @type {any} */
                const elements = elementsOfFvf(fvf, { asDirect3D9: true });
                const vs = [0xfffe0200];
                for (const [i, { Usage, UsageIndex }] of elements.entries())
                {
                    vs.push(0x0200001f, 0x80000000 | Usage | UsageIndex << 16, 0x900f0000 | i);
                }
                vs.push(0x02000001, 0xc00f0000, 0x90e40000, 65535);
                new Uint32Array(core.memory.buffer, core.token_input(), vs.length).set(vs);
                assert.ok(core.compile_fvf(vs.length, fvf, 0, 0) > 0, fvf.toString(16));
                const meta = new Uint32Array(core.memory.buffer, core.wgsl_meta(), 72);
                for (const [i, { Offset, Type }] of elements.entries())
                {
                    assert.equal(meta[40 + i*2], Offset << 16);
                    assert.equal(meta[41 + i*2], Type);
                }
                cases++;
            }
        }
    }
    assert.equal(cases, 140);
});
