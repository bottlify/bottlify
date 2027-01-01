/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * left-by-rust - what of a linked GLSL program the renderer in Rust does not draw. Who draws a
 * process's OpenGL hangs on it (`remote/apis.js` drawnInRust), so it errs to the JavaScript's side:
 * `npm run cdp:language` is red where a program said to be whole here is lost in Rust. What Rust
 * learns to draw leaves this list.
 */

/**
 * What a program showed of GLSL before something of its had to reach who draws: whether it looked
 * for a call of it, and the first thing in a program it linked that Rust leaves undrawn.
 *
 * @typedef {{ shaders: boolean, left: string | null }} GlslSeen
 */

/** What a draw's uniforms and blocks may take, each scalar a vec4 (`glsl_uniforms.rs`). */
const UNIFORM_BYTES = 65536 - 4 * 4 * 128;
/** The textures a pipeline binds (`shader.rs` TEXTURES). */
const TEXTURES = 16;

/** @param {import('./glsl-types.js').SamplerType} type @returns {string | null} */
function leftOfSampler({ dim, array, ms, shadow }){
    return ms ? 'a multisample texture' : dim === 'Buffer' ? 'a buffer texture'
        : array && dim === '1D' ? 'an array of 1D textures'
            : shadow && (array || dim === 'Cube' || dim === '1D')
                ? 'a comparison in a texture that is not a 2D one' : null;
}

/**
 * The first thing of a program Rust leaves undrawn, in words, or null for one it draws whole.
 *
 * @param {import('./glsl-link.js').LinkedProgram} linked
 * @param {boolean} [spirv]  its shaders came as SPIR-V
 * @returns {string | null}
 */
export function leftByRust(linked, spirv = false){
    const bytes = 16 * linked.storeWords
        + linked.blocks.reduce((sum, block)=>sum + block.size, 0);
    const has = (/** @type {readonly unknown[] | undefined} */ list)=>(list?.length ?? 0) > 0;
    return spirv ? 'a SPIR-V shader' : linked.compute ? 'a compute shader'
        : linked.geometry ? 'a geometry shader' : linked.tessEvaluation ? 'a tessellation shader'
            : linked.feedback ? 'transform feedback' : has(linked.storageBlocks)
                ? 'a storage block' : has(linked.images) ? 'an image' : has(linked.counters)
                    ? 'an atomic counter' : linked.outputs.some(one=>one.index === 1)
                        ? 'a second source of blending'
                        : linked.samplers.map(one=>leftOfSampler(one.type)).find(Boolean)
                            ?? (linked.samplers.length > TEXTURES ? 'more than 16 textures'
                                : bytes > UNIFORM_BYTES ? 'uniforms past 64 KB' : null);
}
