/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a device answers a draw of its two stages (`stageProcessing`): the format a
 * fixed-function draw reads and, with a shader bound, what its program is built from. One
 * record a device, filled again when a binding changes: it is read at the draw, never kept.
 *
 * @typedef {{ vertexShader: number, fvf: number, fixedFunctionLayout: any,
 *     fixedFunctionVertex: boolean, pixelShader: number, program: StageProgram | null }}
 *     StageProcessing
 */

/**
 * The shaders parsed and as objects, null for the fixed function; the elements the vertices are
 * read by; and live views of the constants.
 *
 * @typedef {{ readonly vertex: any, vertexShader: any, vertexId: number, readonly pixel: any,
 *     pixelShader: any, pixelId: number, declaration: any, declarationId: number,
 *     vertexConstants: any, pixelConstants: any }} StageProgram
 */

/**
 * @param {any} [vertexConstants] @param {any} [pixelConstants]
 * @returns {{ answer: StageProcessing, program: StageProgram }}  the answer, and the program it
 *     holds while there is one
 */
export const createStageProcessing = (vertexConstants = null, pixelConstants = null)=>({
    answer: { vertexShader: 0, fvf: 0, fixedFunctionLayout: null, fixedFunctionVertex: true,
        pixelShader: 0, program: null },
    program: { vertexShader: null, vertexId: 0, pixelShader: null, pixelId: 0,
        declaration: null, declarationId: 0, vertexConstants, pixelConstants,
        // What the shaders read as, read when it is asked for (`ShaderFunction`).
        get vertex(){
            return this.vertexShader?.parsed ?? null;
        },
        get pixel(){
            return this.pixelShader?.parsed ?? null;
        } },
});
