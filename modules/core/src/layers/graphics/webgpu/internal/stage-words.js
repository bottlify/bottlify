/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a texture stage's words name, apart from the shader made of them
 * (`fixedfunction.js`): a program's own thread checks and records a stage, and
 * where the graphics worker draws it never makes a shader.
 */

/** D3DTOP, the colour and alpha operations a stage can name. */
export const D3DTOP = Object.freeze({
    DISABLE: 1,
    SELECTARG1: 2,
    SELECTARG2: 3,
    MODULATE: 4,
    MODULATE2X: 5,
    MODULATE4X: 6,
    ADD: 7,
    ADDSIGNED: 8,
    ADDSIGNED2X: 9,
    SUBTRACT: 10,
    ADDSMOOTH: 11,
    BLENDDIFFUSEALPHA: 12,
    BLENDTEXTUREALPHA: 13,
    BLENDFACTORALPHA: 14,
    BLENDTEXTUREALPHAPM: 15,
    BLENDCURRENTALPHA: 16,
    MODULATEALPHA_ADDCOLOR: 18,
    MODULATECOLOR_ADDALPHA: 19,
    MODULATEINVALPHA_ADDCOLOR: 20,
    MODULATEINVCOLOR_ADDALPHA: 21,
    BUMPENVMAP: 22,
    BUMPENVMAPLUMINANCE: 23,
    DOTPRODUCT3: 24,
    MULTIPLYADD: 25,
    LERP: 26,
});

/**
 * D3DTA, where a stage argument comes from. The low three bits select. TEMP
 * is a register a stage may write instead of the current colour
 * (D3DTSS_RESULTARG), zero until one does; CONSTANT, Direct3D 9's, is the
 * stage's own D3DTSS_CONSTANT.
 */
export const D3DTA = Object.freeze({
    DIFFUSE: 0,
    CURRENT: 1,
    TEXTURE: 2,
    TFACTOR: 3,
    SPECULAR: 4,
    TEMP: 5,
    CONSTANT: 6,
    SELECTMASK: 0x7,
    COMPLEMENT: 0x10,
    ALPHAREPLICATE: 0x20,
});

/**
 * The coordinate set D3DTSS_TEXCOORDINDEX names. The bits above it are the
 * D3DTSS_TCI_ generation modes (`TCI`).
 */
export const COORD_SET_MASK = 0xffff;

/** D3DTTFF_PROJECTED, as a stage key's `transform` carries it beside the count. */
export const TRANSFORM_PROJECTED = 0x100;

/**
 * Which of an operation's two argument slots it reads.
 *
 * Stage state persists across draws, so a slot the operation does not read
 * holds whatever an unrelated draw left in it, and the API is explicit that
 * such a slot must not matter. Anything driven by the arguments -- which
 * textures a stage needs, above all -- has to ask the operation first.
 *
 * @param {number} op  D3DTOP
 * @param {number} arg1 @param {number} arg2
 * @param {number} [arg0]  ARG0, read by MULTIPLYADD and LERP
 * @returns {number[]} the argument values the operation actually reads
 */
export function argumentsRead(op, arg1, arg2, arg0 = /** @type {number} */ (D3DTA.CURRENT)){
    if (op === D3DTOP.DISABLE)
    {
        return [];
    }
    if (op === D3DTOP.SELECTARG1)
    {
        return [arg1];
    }
    if (op === D3DTOP.SELECTARG2)
    {
        return [arg2];
    }
    // The two three-operand operations read the stage's ARG0 as their third.
    if (op === D3DTOP.MULTIPLYADD || op === D3DTOP.LERP)
    {
        return [arg1, arg2, arg0];
    }
    return [arg1, arg2];
}
