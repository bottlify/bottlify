/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The translator of Direct3D 9 shaders in the core in Rust, for a test that draws nothing. */

import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { utf8 } from '../../../system/text.js';

const wasm = new WebAssembly.Module(readFileSync(new URL('./d3d9.wasm', import.meta.url)));
/** What the core asks of a GPU: each a function that does nothing.
 * @type {Record<string, Record<string, () => number>>} */
const nothing = {};
for (const { module, name } of WebAssembly.Module.imports(wasm))
{
    (nothing[module] ??= {})[name] = ()=>0;
}
const core = /** @type {any} */ (new WebAssembly.Instance(wasm, nothing).exports);

/**
 * A shader's WGSL, or a failure that says where the core stopped.
 *
 * @param {ArrayLike<number>} tokens @param {string} [name] @returns {string}
 */
export function translated(tokens, name = 'a shader'){
    new Uint32Array(core.memory.buffer, core.token_input(), tokens.length).set(tokens);
    const size = core.compile_shader(tokens.length, 0);
    const [at, opcode] = new Uint32Array(core.memory.buffer, core.wgsl_meta(), 2);
    assert.ok(size > 0, `${name}: the core refuses it, ${size} at word ${at}, opcode ${opcode}`);
    return utf8.decode(new Uint8Array(core.memory.buffer, core.wgsl(), size));
}
