/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Which GPU pipeline a draw's state asks for: as words, compared in place at every draw, and as
 * the text the pipelines are kept and labelled by, made once for the words.
 */

import { createWordTable } from '../webgpu/internal/word-table.js';

/**
 * What words stand for: the pipeline's text, and what else follows from them alone.
 *
 * @typedef {{ text: string, pulling: any }} PipelineKey  `pulling` is undefined till asked for
 */

/**
 * What of a draw its pipeline is made from (`render.js` `buildPipeline`), to be filled at each
 * draw and copied by who keeps it.
 */
export const createDrawState = ()=>({
    /** @type {any} */
    vertexShader: null,
    /** @type {any} */
    hullShader: null,
    /** @type {any} */
    pixelShader: null,
    /** @type {any} */
    inputLayout: null,
    /** @type {any} */
    blendState: null,
    /** @type {any} */
    depthStencilState: null,
    /** @type {any} */
    rasterizerState: null,
    topology: '',
    /** @type {(string | null)[]} */
    targetFormats: [],
    /** @type {number[]} */
    targetWriteMasks: [],
    /** @type {string | null} */
    depthFormat: null,
    depthReadOnly: 0,
    sampleMask: 0,
    sampleCount: 1,
    /** @type {number[]} */
    strides: [],
    /** @type {string | null} */
    indexFormat: null,
    layerPass: '',
    viewportPass: '',
    indirect: false,
    /** @type {{ shader: any, gs: any, stage: any, stream: number } | null} */
    geometry: null,
    vsVariant: '',
    psVariant: '',
    earlyDepth: '',
});

/** @typedef {ReturnType<typeof createDrawState>} DrawState */

/** @param {DrawState} state @returns {DrawState} one the next draw does not write over */
export const keptState = state=>({ ...state,
    geometry: state.geometry && { ...state.geometry }, targetFormats: [...state.targetFormats],
    targetWriteMasks: [...state.targetWriteMasks], strides: [...state.strides] });

/** More words than a state has: eight targets, thirty-two strides and some thirty beside. */
const MOST_WORDS = 96;

/** A renderer's pipeline keys: the objects a state names are numbered as they are met. */
export function createPipelineKeys(){
    /** @type {WeakMap<object, number>} */
    const ids = new WeakMap();
    let nextId = 1;
    /** @param {any} object */
    const idOf = object=>{
        if (!object)
        {
            return 0;
        }
        let id = ids.get(object);
        if (!id)
        {
            id = nextId++;
            ids.set(object, id);
        }
        return id;
    };
    /** @type {Map<string, number>} */
    const numbers = new Map([['', 0]]);
    /** A name as a word: formats, topologies and what a draw says of itself. */
    const numberOf = (/** @type {string | null} */ name)=>{
        let number = numbers.get(name ?? '');
        if (number === undefined)
        {
            number = numbers.size;
            numbers.set(/** @type {string} */ (name), number);
        }
        return number;
    };

    /** @param {DrawState} state @returns {string} */
    const textOf = state=>{
        const key = [
            idOf(state.vertexShader), idOf(state.pixelShader), idOf(state.inputLayout),
            idOf(state.blendState), idOf(state.depthStencilState), idOf(state.rasterizerState),
            state.topology, state.targetFormats.join(','), state.targetWriteMasks.join(','),
            state.depthFormat ?? '-', state.depthReadOnly, state.sampleMask >>> 0,
            state.sampleCount, state.strides.join(','), state.indexFormat ?? '-',
            state.indirect ? 'indirect' : '', state.layerPass, state.viewportPass,
            state.earlyDepth,
        ].join('|');
        const keyed = state.hullShader ? `${key}|hs:${idOf(state.hullShader)}`
            : state.geometry ? `${key}|gs:${idOf(state.geometry.shader)}:${state.geometry.stream}`
                : key;
        // Only a draw whose views make a variant of a shader says so.
        return state.vsVariant || state.psVariant
            ? `${keyed}|v:${state.vsVariant}/${state.psVariant}`
            : keyed;
    };

    const words = new Int32Array(MOST_WORDS);
    /** Everything `textOf` writes, each part at its place. @param {DrawState} state */
    const wordsOf = state=>{
        let at = 0;
        words[at++] = idOf(state.vertexShader);
        words[at++] = idOf(state.pixelShader);
        words[at++] = idOf(state.inputLayout);
        words[at++] = idOf(state.blendState);
        words[at++] = idOf(state.depthStencilState);
        words[at++] = idOf(state.rasterizerState);
        words[at++] = numberOf(state.topology);
        words[at++] = numberOf(state.depthFormat);
        words[at++] = state.depthReadOnly;
        words[at++] = state.sampleMask;
        words[at++] = state.sampleCount;
        words[at++] = numberOf(state.indexFormat);
        words[at++] = state.indirect ? 1 : 0;
        words[at++] = numberOf(state.layerPass);
        words[at++] = numberOf(state.viewportPass);
        words[at++] = numberOf(state.earlyDepth);
        words[at++] = idOf(state.hullShader);
        words[at++] = state.geometry ? idOf(state.geometry.shader) : 0;
        words[at++] = state.geometry ? state.geometry.stream : 0;
        words[at++] = numberOf(state.vsVariant);
        words[at++] = numberOf(state.psVariant);
        words[at++] = state.targetFormats.length;
        for (let slot = 0; slot < state.targetFormats.length; slot++)
        {
            words[at++] = numberOf(state.targetFormats[slot]);
            words[at++] = state.targetWriteMasks[slot];
        }
        for (let slot = 0; slot < state.strides.length; slot++)
        {
            words[at++] = state.strides[slot];
        }
        return at;
    };

    /** The state being asked for, for the table to make its text from. */
    let asked = createDrawState();
    const find = createWordTable(()=>/** @type {PipelineKey} */ ({ text: textOf(asked),
        pulling: undefined }));
    return {
        idOf,
        textOf,
        /**
         * The key of a draw's state; makes nothing for one met before.
         *
         * @param {DrawState} state @returns {PipelineKey}
         */
        of(state){
            asked = state;
            return find(words, wordsOf(state));
        },
    };
}
