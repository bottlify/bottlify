/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the Direct3D 8 and 9 specifications let a program create, the core compiles: a small shader
 * for each version, instruction, register, modifier and way of flow. One it refuses is a draw the
 * player does not see. What they draw is `tools/gates/d3d9-shader-kinds.mjs`'s.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { NOT_TAKEN, VERSIONS, shadersOf } from './shader-kinds.fixture.js';

const wasm = new WebAssembly.Module(readFileSync(new URL('./d3d9.wasm', import.meta.url)));
/** The core with no GPU: each thing it asks for is a function that does nothing. */
const core = /** @type {any} */ (new WebAssembly.Instance(wasm, Object.fromEntries(Object.entries(
    Object.groupBy(WebAssembly.Module.imports(wasm), one=>one.module)).map(([name, all])=>
    [name, Object.fromEntries((all ?? []).map(one=>[one.name, ()=>0]))]))).exports);

for (const [version, of] of VERSIONS)
{
    test(`${version}: each shader the specification allows is compiled`, ()=>{
        const shaders = shadersOf(of);
        assert.ok(shaders.length > 50, `${shaders.length} of them`);
        /** @type {string[]} */
        const refused = [];
        for (const [name, tokens] of shaders)
        {
            new Uint32Array(core.memory.buffer, core.token_input(), tokens.length).set(tokens);
            const size = core.compile_shader(tokens.length, 0);
            const [at, opcode] = new Uint32Array(core.memory.buffer, core.wgsl_meta(), 2);
            size > 0 || refused.push(`${name}: ${size} at word ${at}, opcode ${opcode}`);
        }
        // What is taken by now is taken out of the list there.
        const known = shaders.filter(([name])=>NOT_TAKEN.has(`${version} ${name}`)).length;
        assert.deepEqual(refused.filter(line=>
            !NOT_TAKEN.has(`${version} ${line.slice(0, line.indexOf(':'))}`)), []);
        assert.equal(refused.length, known);
    });
}
