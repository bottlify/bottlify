/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * State blocks: a set of device state a program names once and applies later.
 *
 * A block is a record of *which* states it holds and *what* they held when
 * it was last captured. Which states is fixed when the block is made -- by
 * recording, or by asking for one of the three predefined sets -- and never
 * changes; what they hold changes on every Capture. Apply writes the record
 * back into the device and touches nothing outside it.
 *
 * The predefined sets are tables, because that is what they are: the
 * documentation assigns each render state to the pixel half or the vertex
 * half (a few, the fog distances and the shade mode, to both), and a program
 * that makes a pixel block and applies it expects the vertex half untouched.
 *
 * Recording is the other way a block gets its set, and in this version what
 * is recorded is *not* applied to the device: a program that sets the
 * lighting off between Begin and End reads it back as on, and only Apply
 * turns it off. The device owns that rule; this file only supplies the record
 * it writes into.
 */

import { D3DRS } from './constants.js';
import { MAX_STREAMS } from './declaration.js';
import { BlockResources } from '../d3d8/stateblock.js';
import { rebound } from './resources.js';
import { D3DSAMP, D3DTSS9 } from './samplerstates.js';

/** D3DSTATEBLOCKTYPE. */
export const D3DSBT = Object.freeze({ ALL: 1, PIXELSTATE: 2, VERTEXSTATE: 3 });

/** The render states a pixel block holds, by name. */
export const PIXEL_RENDER_STATES = Object.freeze([
    'ZENABLE', 'FILLMODE', 'SHADEMODE', 'ZWRITEENABLE', 'ALPHATESTENABLE', 'LASTPIXEL',
    'SRCBLEND', 'DESTBLEND', 'ZFUNC', 'ALPHAREF', 'ALPHAFUNC', 'DITHERENABLE',
    'FOGSTART', 'FOGEND', 'FOGDENSITY', 'ALPHABLENDENABLE', 'DEPTHBIAS', 'STENCILENABLE',
    'STENCILFAIL', 'STENCILZFAIL', 'STENCILPASS', 'STENCILFUNC', 'STENCILREF', 'STENCILMASK',
    'STENCILWRITEMASK', 'TEXTUREFACTOR', 'WRAP0', 'WRAP1', 'WRAP2', 'WRAP3', 'WRAP4', 'WRAP5',
    'WRAP6', 'WRAP7', 'WRAP8', 'WRAP9', 'WRAP10', 'WRAP11', 'WRAP12', 'WRAP13', 'WRAP14',
    'WRAP15', 'COLORWRITEENABLE', 'BLENDOP', 'SCISSORTESTENABLE', 'SLOPESCALEDEPTHBIAS',
    'ANTIALIASEDLINEENABLE', 'TWOSIDEDSTENCILMODE', 'CCW_STENCILFAIL', 'CCW_STENCILZFAIL',
    'CCW_STENCILPASS', 'CCW_STENCILFUNC', 'COLORWRITEENABLE1', 'COLORWRITEENABLE2',
    'COLORWRITEENABLE3', 'BLENDFACTOR', 'SRGBWRITEENABLE', 'SEPARATEALPHABLENDENABLE',
    'SRCBLENDALPHA', 'DESTBLENDALPHA', 'BLENDOPALPHA',
]);

/** The render states a vertex block holds, by name. */
export const VERTEX_RENDER_STATES = Object.freeze([
    'CULLMODE', 'FOGCOLOR', 'FOGTABLEMODE', 'FOGSTART', 'FOGEND', 'FOGDENSITY',
    'RANGEFOGENABLE', 'AMBIENT', 'COLORVERTEX', 'FOGVERTEXMODE', 'CLIPPING', 'LIGHTING',
    'LOCALVIEWER', 'EMISSIVEMATERIALSOURCE', 'AMBIENTMATERIALSOURCE', 'DIFFUSEMATERIALSOURCE',
    'SPECULARMATERIALSOURCE', 'VERTEXBLEND', 'CLIPPLANEENABLE', 'POINTSIZE', 'POINTSIZE_MIN',
    'POINTSPRITEENABLE', 'POINTSCALEENABLE', 'POINTSCALE_A', 'POINTSCALE_B', 'POINTSCALE_C',
    'MULTISAMPLEANTIALIAS', 'MULTISAMPLEMASK', 'PATCHEDGESTYLE', 'POINTSIZE_MAX',
    'INDEXEDVERTEXBLENDENABLE', 'TWEENFACTOR', 'NORMALIZENORMALS', 'SPECULARENABLE',
    'SHADEMODE', 'FOGENABLE', 'POSITIONDEGREE', 'NORMALDEGREE', 'MINTESSELLATIONLEVEL',
    'MAXTESSELLATIONLEVEL', 'ADAPTIVETESS_X', 'ADAPTIVETESS_Y', 'ADAPTIVETESS_Z',
    'ADAPTIVETESS_W', 'ENABLEADAPTIVETESSELLATION',
]);

/** @param {readonly string[]} names @returns {Set<number>} */
const statesNamed = names=>new Set(names.map(name=>{
    const state = D3DRS[/** @type {keyof typeof D3DRS} */ (name)];
    if (state === undefined)
    {
        throw new Error(`graphics/d3d9: ${name} is not a render state`);
    }
    return state;
}));

const PIXEL_STATES = statesNamed(PIXEL_RENDER_STATES);
const VERTEX_STATES = statesNamed(VERTEX_RENDER_STATES);

/** How many texture stages and how many samplers a block walks. */
const STAGES = 8;
const SAMPLERS = 16;
/** The four vertex samplers, numbered from D3DVERTEXTEXTURESAMPLER0. */
const VERTEX_SAMPLER_FIRST = 257;
const VERTEX_SAMPLER_COUNT = 4;

/**
 * @typedef {Object} ValueRecord
 *     The values a block can hold. A map with no entry, or a field left
 *     undefined, is a state the block does not hold and Apply leaves alone.
 * @property {Map<number, number>} renderStates
 * @property {Map<number, number>} stageStates    Keyed by (stage << 8) | type.
 * @property {Map<number, number>} samplerStates  Keyed by (sampler << 8) | type, in D3DSAMP.
 * @property {Map<number, Float32Array>} transforms
 * @property {Map<number, { light: any, enabled: boolean }>} lights
 * @property {Map<number, Float32Array>} vertexConstantsF   Per register, four floats.
 * @property {Map<number, Int32Array>} vertexConstantsI
 * @property {Map<number, number>} vertexConstantsB
 * @property {Map<number, Float32Array>} pixelConstantsF
 * @property {Map<number, Int32Array>} pixelConstantsI
 * @property {Map<number, number>} pixelConstantsB
 * @property {Map<number, Float32Array>} clipPlanes
 * @property {any} [material]
 * @property {any} [viewport]
 * @property {any} [scissor]
 * @property {number} [nPatchMode]
 */

/** The stages' and the samplers' states, by `(stage << 8) | state`. @param {number} first
 * @param {number} count @param {{ [name: string]: number }} states */
const keysOf = (first, count, states)=>Array.from({ length: count }, (_, k)=>
    Object.values(states).map(state=>(first + k) << 8 | state)).flat();
const STAGE_KEYS = keysOf(0, STAGES, D3DTSS9);
const SAMPLER_KEYS = keysOf(0, SAMPLERS, D3DSAMP);
const VERTEX_SAMPLER_KEYS = keysOf(VERTEX_SAMPLER_FIRST, VERTEX_SAMPLER_COUNT, D3DSAMP);

/**
 * What of the states with a number each a block of a predefined kind holds.
 *
 * @param {number} type  D3DSBT
 */
export function statesOfKind(type){
    const pixel = type !== D3DSBT.VERTEXSTATE;
    const vertex = type !== D3DSBT.PIXELSTATE;
    // cold: once a block, as it is made.
    return {
        // cold: the same.
        renderStates: new Set([...pixel ? PIXEL_STATES : [], ...vertex ? VERTEX_STATES : []]),
        stageStates: pixel ? STAGE_KEYS : [],
        // cold: the same.
        samplerStates: [...pixel ? SAMPLER_KEYS : [], ...vertex ? VERTEX_SAMPLER_KEYS : []],
    };
}

/**
 * @typedef {Object} ValueBlock  what of a state block is values
 * @property {() => void} capture @property {() => void} apply @property {() => void} letGo
 * @property {ValueRecord} [record]
 * @property {{ renderStates: Iterable<number>, transforms: Iterable<number>,
 *     stageStates: Iterable<number>, samplerStates: Iterable<number>, viewport: boolean,
 *     scissor: boolean }} holds  which it holds of what the guest's own getters read
 */

/** What a block binds, each undefined where the block does not name it and null for none. */
export class BoundRecord extends BlockResources {
    /** @type {Map<number, number>} */
    streamFrequencies = new Map();

    /** @type {any} */
    #indices;
    /** @type {any} */
    #vertexShader;
    /** @type {any} */
    #pixelShader;
    /** @type {{ declaration: any, fvf: number } | undefined} */
    #declaration;

    get indices(){
        return this.#indices;
    }

    set indices(value){
        this.#indices = rebound(this.#indices, value);
    }

    get vertexShader(){
        return this.#vertexShader;
    }

    set vertexShader(value){
        this.#vertexShader = rebound(this.#vertexShader, value);
    }

    get pixelShader(){
        return this.#pixelShader;
    }

    set pixelShader(value){
        this.#pixelShader = rebound(this.#pixelShader, value);
    }

    get vertexDeclaration(){
        return this.#declaration;
    }

    set vertexDeclaration(value){
        rebound(this.#declaration?.declaration, value?.declaration);
        this.#declaration = value;
    }

    letGo(){
        super.letGo();
        this.indices = this.vertexShader = this.pixelShader = this.vertexDeclaration = undefined;
    }
}

/**
 * @typedef {Object} BoundView  what the device has bound, as a block reads and writes it
 * @property {Map<number, any>} textures
 * @property {Map<number, { buffer: any, offset: number, stride: number }>} streams
 * @property {Map<number, number>} streamFrequencies
 * @property {{ declaration: any, fvf: number }} vertexDeclaration
 * @property {any} vertexShader
 * @property {any} pixelShader
 * @property {any} indices
 */

/**
 * Names every binding of the given kind into the record, as it is now.
 *
 * @param {BoundRecord} record @param {number} type   D3DSBT @param {BoundView} view
 */
export function fillBound(record, type, view){
    if (type !== D3DSBT.VERTEXSTATE)
    {
        record.pixelShader = null;
    }
    if (type !== D3DSBT.PIXELSTATE)
    {
        record.vertexDeclaration = { declaration: null, fvf: 0 };
        record.vertexShader = null;
    }
    if (type === D3DSBT.ALL)
    {
        for (let stage = 0; stage < STAGES; stage++)
        {
            record.textures.set(stage, null);
        }
        // Every stream, set or not: a capture of a block of everything takes
        // a stream set after it was made.
        for (let index = 0; index < MAX_STREAMS; index++)
        {
            record.streams.set(index, { buffer: null, offset: 0, stride: 0 });
            record.streamFrequencies.set(index, 1);
        }
        record.indices = null;
    }
    captureBound(record, view);
}

/**
 * The record takes what the device has bound. Which bindings it holds does not change.
 *
 * @param {BoundRecord} record @param {BoundView} view
 * @param {boolean} [keepsOffsets]  a stream keeps
 *     the offset it had, as Capture does on Windows: it takes a stream's
 *     buffer and stride, not its offset (Wine's stateblock test, a block made
 *     with D3DSBT_ALL, captured, then applied).
 */
export function captureBound(record, view, keepsOffsets = false){
    record.captureTextures(view.textures);
    for (const index of record.streams.keys())
    {
        const held = view.streams.get(index);
        const offset = keepsOffsets ? record.streams.get(index)?.offset ?? 0
            : held?.offset ?? 0;
        record.streams.set(index, held
            ? { buffer: held.buffer, offset, stride: held.stride }
            : { buffer: null, offset, stride: 0 });
    }
    for (const index of record.streamFrequencies.keys())
    {
        record.streamFrequencies.set(index, view.streamFrequencies.get(index) ?? 1);
    }
    if (record.vertexDeclaration !== undefined)
    {
        // Replaced when another is bound, never written into.
        record.vertexDeclaration = view.vertexDeclaration;
    }
    if (record.vertexShader !== undefined)
    {
        record.vertexShader = view.vertexShader;
    }
    if (record.pixelShader !== undefined)
    {
        record.pixelShader = view.pixelShader;
    }
    if (record.indices !== undefined)
    {
        record.indices = view.indices;
    }
}

/** Binds what the record holds. @param {BoundRecord} record @param {BoundView} view */
export function applyBound(record, view){
    record.textures.forEach((texture, stage)=>{
        if (texture)
        {
            view.textures.set(stage, texture);
        }
        else
        {
            view.textures.delete(stage);
        }
    });
    for (const [index, held] of record.streams)
    {
        view.streams.set(index, { buffer: held.buffer, offset: held.offset, stride: held.stride });
    }
    for (const [index, frequency] of record.streamFrequencies)
    {
        view.streamFrequencies.set(index, frequency);
    }
    // A block that holds no declaration leaves the device's as it is, though
    // it captured that nothing: Windows applies none (Wine's
    // test_vertex_declaration_stateblock).
    if (record.vertexDeclaration !== undefined
        && (record.vertexDeclaration.declaration !== null || record.vertexDeclaration.fvf !== 0))
    {
        view.vertexDeclaration = record.vertexDeclaration;
    }
    if (record.vertexShader !== undefined)
    {
        view.vertexShader = record.vertexShader;
    }
    if (record.pixelShader !== undefined)
    {
        view.pixelShader = record.pixelShader;
    }
    if (record.indices !== undefined)
    {
        view.indices = record.indices;
    }
}

/**
 * @typedef {Object} StateBlock
 * @property {BoundRecord} bound
 * @property {ValueBlock} values
 * @property {number} refCount
 * @property {boolean} destroyed  whether its last reference has gone for good
 * @property {() => number} addRef
 * @property {() => number} release
 * @property {() => number} Capture
 * @property {() => number} Apply
 */

/**
 * @param {Object} options
 * @param {BoundRecord} options.bound
 * @param {ValueBlock} options.values
 * @param {import('./resources.js').ReferenceCount} options.count
 * @param {() => number} options.capture   The device's, which knows whether it is recording.
 * @param {() => number} options.apply
 * @returns {StateBlock}
 */
export function createStateBlock(options){
    return {
        bound: options.bound,
        values: options.values,
        get refCount(){
            return options.count.value;
        },
        get destroyed(){
            return options.count.destroyed;
        },
        addRef: ()=>options.count.addRef(),
        release: ()=>options.count.release(),
        Capture: ()=>options.capture(),
        Apply: ()=>options.apply(),
    };
}
