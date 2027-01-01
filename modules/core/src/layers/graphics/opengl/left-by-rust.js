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

/** What came too late: linked once Rust drew already, by what it is (`remote/opengl.js`).
 * @type {Map<string, number>} */
const late = new Map();

/** A program Rust leaves, linked after who draws was settled for it. @param {string} what */
export const leftTooLate = what=>void late.set(what, (late.get(what) ?? 0) + 1);

/** Those, on a report's line: each is drawn in part or not at all. */
// cold: for a report.
export const lateLine = ()=>[...late].map(([what, times])=>`${what} ${times}`).join(', ') || 'none';

/** What a program has none of, or a list with nothing in it, to be drawn whole: in words. */
const WHOLE = /** @type {const} */ ([['compute', 'a compute shader'],
    ['geometry', 'a geometry shader'], ['tessEvaluation', 'a tessellation shader']]);

/**
 * The first thing of a program Rust leaves undrawn, in words, or null for one it draws whole.
 *
 * @param {import('./glsl-link.js').LinkedProgram} linked
 * @param {boolean} [spirv]  its shaders came as SPIR-V
 * @returns {string | null}
 */
export function leftByRust(linked, spirv = false){
    if (spirv)
    {
        return 'a SPIR-V shader';
    }
    for (const [part, words] of WHOLE)
    {
        const one = linked[part];
        if (Array.isArray(one) ? one.length > 0 : one)
        {
            return words;
        }
    }
    if (linked.feedback && linked.samplers.length > 0)
    {
        // Captured by a pass that binds no texture, and which stage reads one is not said here.
        return 'transform feedback of a program with textures';
    }
    for (const { stages } of linked.storageBlocks ?? [])
    {
        // Read in copies of a size known beforehand: only the fragment stage has the buffer.
        if (stages.vertex)
        {
            return 'a storage block in a vertex shader';
        }
    }
    for (const { type } of linked.images ?? [])
    {
        if (type.dim === '1D')
        {
            return 'an image of one dimension';
        }
    }
    let bytes = 16 * linked.storeWords;
    for (const { size } of linked.blocks)
    {
        bytes += size;
    }
    return linked.samplers.length > TEXTURES ? 'more than 16 textures'
        : bytes > UNIFORM_BYTES ? 'uniforms past 64 KB' : null;
}
