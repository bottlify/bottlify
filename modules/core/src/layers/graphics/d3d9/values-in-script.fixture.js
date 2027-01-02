/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The values a Direct3D 9 device is set to, kept in script: what `states.js` has for a device that
 * draws by `d3d8/render.js`, which reads them whole. No program's device has these.
 */

import { STAGE_COUNT, D3DTS } from '../d3d8/constants.js';
import { IDENTITY, multiplyMatrices } from '../d3d8/matrix.js';
import {
    LIGHT_ENABLED, answerViewport, copyLight, copyMaterial, createViewports, sameLight,
    sameMaterial, samePlane, sameViewport, writeLight, writeMaterial,
} from '../d3d8/state-values.js';
import { captureInto } from '../d3d8/stateblock.js';
import { createDefaultStageStates } from '../d3d8/stagestates.js';
import { fullTarget, viewportState, wholeTarget } from '../webgpu/internal/viewport.js';
import { copyFloats } from '../../../system/floats.js';
import { unsignedOf } from '../../../system/kept-numbers.js';
import { D3DERR_INVALIDCALL, D3DLIGHTTYPE, D3D_OK } from './constants.js';
import { createDefaultRenderStates } from './renderstates.js';
import { CONSTANT_FILE, createConstantFile } from './shader.js';
import { D3DSBT, statesOfKind } from './stateblock.js';
import {
    D3DSAMP, D3DTSS9, SAMPLER_STATE_KEY, addDirect3D9StageDefaults, isSampler,
} from './samplerstates.js';

/** @typedef {import('../d3d8/state-values.js').Light} Light */
/** @typedef {import('../d3d8/state-values.js').Material} Material */
/** @typedef {{ left: number, top: number, right: number, bottom: number }} Rect */
/** @typedef {import('./stateblock.js').ValueRecord} ValueRecord */

/** A clip plane never set. */
const NO_PLANE = new Float32Array(4);
const STAGE_STATE_TYPES = new Set(/** @type {number[]} */ (Object.values(D3DTSS9)));
const SAMPLER_STATE_TYPES = new Set(/** @type {number[]} */ (Object.values(D3DSAMP)));

/**
 * What a light holds before anything has been written into it -- which is not
 * what an unwritten light reads back as. There is no such thing: reading a
 * light index that was never written fails. This is the record enabling one
 * brings into existence.
 *
 * @returns {Light}
 */
function defaultLight(){
    return {
        Type: D3DLIGHTTYPE.DIRECTIONAL,
        Diffuse: { r: 1.0, g: 1.0, b: 1.0, a: 0.0 },
        Specular: { r: 0.0, g: 0.0, b: 0.0, a: 0.0 },
        Ambient: { r: 0.0, g: 0.0, b: 0.0, a: 0.0 },
        Position: { x: 0.0, y: 0.0, z: 0.0 },
        Direction: { x: 0.0, y: 0.0, z: 1.0 },
        Range: 0.0,
        Falloff: 0.0,
        Attenuation0: 0.0,
        Attenuation1: 0.0,
        Attenuation2: 0.0,
        Theta: 0.0,
        Phi: 0.0,
    };
}

/**
 * The material a fresh device has: white diffuse and ambient, no highlight and
 * no glow.
 *
 * Not all zeros, which is what an unseeded structure would be. Geometry that
 * never calls SetMaterial and carries no vertex colour takes every term from
 * here, so a black default lights it to black -- and the whole model
 * disappears while every state a program can read back still says what it
 * expects. The ambient term costs nothing by default because D3DRS_AMBIENT
 * starts black; it matters the moment a program sets one.
 */
function defaultMaterial(){
    const white = ()=>({ r: 1, g: 1, b: 1, a: 1 });
    const black = ()=>({ r: 0, g: 0, b: 0, a: 0 });
    return { Diffuse: white(), Ambient: white(), Specular: black(), Emissive: black(), Power: 0 };
}

/** @returns {ValueRecord} a record holding nothing yet */
const emptyValues = ()=>({
    renderStates: new Map(),
    stageStates: new Map(),
    samplerStates: new Map(),
    transforms: new Map(),
    lights: new Map(),
    vertexConstantsF: new Map(),
    vertexConstantsI: new Map(),
    vertexConstantsB: new Map(),
    pixelConstantsF: new Map(),
    pixelConstantsI: new Map(),
    pixelConstantsB: new Map(),
    clipPlanes: new Map(),
});

/**
 * @typedef {Object} ValueView  the device's values, as a block reads and writes them
 * @property {Map<number, number>} renderStates
 * @property {(stage: number) => Map<number, number>} stageStates
 * @property {Map<number, Float32Array>} transforms
 * @property {Map<number, { light: any, enabled: boolean }>} lights
 * @property {() => void} lightsChanged
 * @property {() => any} defaultLight   What enabling an unwritten light brings into being.
 * @property {import('./shader.js').ConstantFile} vertexConstants
 * @property {import('./shader.js').ConstantFile} pixelConstants
 * @property {Map<number, Float32Array>} clipPlanes
 * @property {number} maxClipPlanes
 * @property {any} material
 * @property {any} viewport
 * @property {any} scissor
 * @property {number} nPatchMode
 */

/**
 * Names every value of the given kind into the record, as it is now.
 *
 * @param {ValueRecord} record @param {number} type   D3DSBT @param {ValueView} view
 */
function fillValues(record, type, view){
    const pixel = type !== D3DSBT.VERTEXSTATE;
    const vertex = type !== D3DSBT.PIXELSTATE;
    const all = type === D3DSBT.ALL;

    const { renderStates, stageStates, samplerStates } = statesOfKind(type);
    for (const [map, keys] of /** @type {const} */ ([[record.renderStates, renderStates],
        [record.stageStates, stageStates], [record.samplerStates, samplerStates]]))
    {
        for (const key of keys)
        {
            map.set(key, 0);
        }
    }
    if (pixel)
    {
        for (let register = 0; register < view.pixelConstants.floats.length / 4; register++)
        {
            record.pixelConstantsF.set(register, new Float32Array(4));
        }
        for (let register = 0; register < view.pixelConstants.ints.length / 4; register++)
        {
            record.pixelConstantsI.set(register, new Int32Array(4));
        }
        for (let register = 0; register < view.pixelConstants.bools.length; register++)
        {
            record.pixelConstantsB.set(register, 0);
        }
    }
    if (vertex)
    {
        for (const index of view.lights.keys())
        {
            record.lights.set(index, { light: null, enabled: false });
        }
        for (let register = 0; register < view.vertexConstants.floats.length / 4; register++)
        {
            record.vertexConstantsF.set(register, new Float32Array(4));
        }
        for (let register = 0; register < view.vertexConstants.ints.length / 4; register++)
        {
            record.vertexConstantsI.set(register, new Int32Array(4));
        }
        for (let register = 0; register < view.vertexConstants.bools.length; register++)
        {
            record.vertexConstantsB.set(register, 0);
        }
        record.nPatchMode = 0;
    }
    if (all)
    {
        for (const key of view.transforms.keys())
        {
            record.transforms.set(key, new Float32Array(16));
        }
        record.material = null;
        record.viewport = null;
        record.scissor = null;
        for (let index = 0; index < view.maxClipPlanes; index++)
        {
            record.clipPlanes.set(index, new Float32Array(4));
        }
    }
    captureValues(record, view);
}

/**
 * @param {Map<number, Float32Array>} floats
 * @param {Map<number, Int32Array>} ints
 * @param {Map<number, number>} bools
 * @param {import('./shader.js').ConstantFile} file
 */
function captureConstants(floats, ints, bools, file){
    for (const register of floats.keys())
    {
        captureInto(floats, register, file.floats.subarray(register * 4, register * 4 + 4),
            Float32Array);
    }
    for (const register of ints.keys())
    {
        captureInto(ints, register, file.ints.subarray(register * 4, register * 4 + 4),
            Int32Array);
    }
    for (const register of bools.keys())
    {
        bools.set(register, file.bools[register]);
    }
}

/** A boolean register's value, handed to its setter. */
const ONE = [0];

/**
 * @param {Map<number, Float32Array>} floats
 * @param {Map<number, Int32Array>} ints
 * @param {Map<number, number>} bools
 * @param {import('./shader.js').ConstantFile} file
 */
function applyConstants(floats, ints, bools, file){
    for (const [register, values] of floats)
    {
        file.setF(register, values, 1);
    }
    for (const [register, values] of ints)
    {
        file.setI(register, values, 1);
    }
    for (const [register, value] of bools)
    {
        ONE[0] = value;
        file.setB(register, ONE, 1);
    }
}

/** The record's values take the device's. @param {ValueRecord} record @param {ValueView} view */
function captureValues(record, view){
    for (const state of record.renderStates.keys())
    {
        record.renderStates.set(state, view.renderStates.get(state) ?? 0);
    }
    for (const key of record.stageStates.keys())
    {
        record.stageStates.set(key, view.stageStates(key >>> 8).get(key & 0xff) ?? 0);
    }
    for (const key of record.samplerStates.keys())
    {
        record.samplerStates.set(key,
            view.stageStates(key >>> 8).get(SAMPLER_STATE_KEY[key & 0xff]) ?? 0);
    }
    for (const type of record.transforms.keys())
    {
        captureInto(record.transforms, type, view.transforms.get(type) ?? IDENTITY,
            Float32Array);
    }
    for (const index of record.lights.keys())
    {
        const held = view.lights.get(index);
        record.lights.set(index, held
            ? { light: copyLight(held.light), enabled: held.enabled }
            : { light: null, enabled: false });
    }
    captureConstants(record.vertexConstantsF, record.vertexConstantsI, record.vertexConstantsB,
        view.vertexConstants);
    captureConstants(record.pixelConstantsF, record.pixelConstantsI, record.pixelConstantsB,
        view.pixelConstants);
    for (const index of record.clipPlanes.keys())
    {
        captureInto(record.clipPlanes, index, view.clipPlanes.get(index) ?? [0, 0, 0, 0],
            Float32Array);
    }
    if (record.material !== undefined)
    {
        record.material = view.material;
    }
    if (record.viewport !== undefined)
    {
        record.viewport = view.viewport;
    }
    if (record.scissor !== undefined)
    {
        record.scissor = view.scissor;
    }
    if (record.nPatchMode !== undefined)
    {
        record.nPatchMode = view.nPatchMode;
    }
}

/** Writes the record into the device. @param {ValueRecord} record @param {ValueView} view */
function applyValues(record, view){
    // By forEach: an entry array per state, made by `for (const [k, v] of map)`,
    // was most of what a block applied between draws allocated.
    record.renderStates.forEach((value, state)=>{
        view.renderStates.set(state, value);
    });
    record.stageStates.forEach((value, key)=>{
        view.stageStates(key >>> 8).set(key & 0xff, value);
    });
    record.samplerStates.forEach((value, key)=>{
        view.stageStates(key >>> 8).set(SAMPLER_STATE_KEY[key & 0xff], value);
    });
    for (const [type, matrix] of record.transforms)
    {
        view.transforms.set(type, new Float32Array(matrix));
    }
    if (record.lights.size > 0)
    {
        for (const [index, held] of record.lights)
        {
            // A light recorded by enabling alone keeps whatever light the
            // device holds at that index, brought into being if none was.
            const light = held.light ?? view.lights.get(index)?.light ?? view.defaultLight();
            view.lights.set(index, { light: copyLight(light), enabled: held.enabled });
        }
        view.lightsChanged();
    }
    applyConstants(record.vertexConstantsF, record.vertexConstantsI, record.vertexConstantsB,
        view.vertexConstants);
    applyConstants(record.pixelConstantsF, record.pixelConstantsI, record.pixelConstantsB,
        view.pixelConstants);
    for (const [index, plane] of record.clipPlanes)
    {
        view.clipPlanes.set(index, new Float32Array(plane));
    }
    if (record.material)
    {
        view.material = record.material;
    }
    if (record.viewport)
    {
        view.viewport = record.viewport;
    }
    if (record.scissor)
    {
        view.scissor = record.scissor;
    }
    if (record.nPatchMode !== undefined)
    {
        view.nPatchMode = record.nPatchMode;
    }
}

/** @param {{ caps: { maxPointSize: number, maxUserClipPlanes: number }, extended: boolean,
 *     software: boolean, marks: import('../d3d8/draw-marks.js').DrawMarks,
 *     present: () => import('./validity.js').PresentParameters, pastHardware: () => void,
 *     viewportRefused: (value: any) => void }} of  as `states.js` says of each */
export function createValuesInScript(of){
    const { caps, marks } = of;

    /** @type {Map<number, number>} */
    let renderStates = createDefaultRenderStates({
        enableAutoDepthStencil: of.present().enableAutoDepthStencil === true,
        maxPointSize: caps.maxPointSize,
    });

    /** @type {Map<number, { light: Light, enabled: boolean }>} */
    let lights = new Map();
    let lightsVersion = 0;
    /** By stage, a sampler's past them, each made on first touch. @type {Map<number, number>[]} */
    const stageStates = [];
    /** @type {Map<number, Float32Array>} D3DTS -> the matrix; absent means identity */
    let transforms = new Map();
    /** @type {Material} */
    let material = defaultMaterial();
    /** Raised whenever the material changes: it is written over, never replaced. */
    let materialVersion = 0;
    const viewportOf = createViewports();
    /** @type {Map<number, Float32Array>} */
    let clipPlanes = new Map();
    /** @param {number} index @returns {number} the plane an index names */
    const clipPlaneAt = index=>Math.min(index >>> 0, caps.maxUserClipPlanes - 1);
    let nPatchMode = 0;
    const vertexConstants = createConstantFile(of.extended
        && of.software
        ? { ...CONSTANT_FILE.vertex, floats: 2048 } : CONSTANT_FILE.vertex);
    const pixelConstants = createConstantFile(CONSTANT_FILE.pixel);
    /** What of a block being recorded is a value. @type {ValueRecord | null} */
    let recording = null;

    /** @param {number} stage @returns {Map<number, number>} */
    const stageStatesFor = stage=>stageStates[stage] ?? madeStageStates(stage);
    /** @param {number} stage */
    const madeStageStates = stage=>{
        while (stageStates.length <= stage)
        {
            stageStates.push(/** @type {any} */ (undefined));
        }
        return stageStates[stage] = addDirect3D9StageDefaults(createDefaultStageStates(stage));
    };

    /** @type {import('../webgpu/contract.js').ViewportState} */
    let viewport = fullTarget({
        width: of.present().backBufferWidth ?? 640,
        height: of.present().backBufferHeight ?? 480,
    });
    /** @type {Rect} */
    let scissor = {
        left: 0, top: 0,
        right: of.present().backBufferWidth ?? 640,
        bottom: of.present().backBufferHeight ?? 480,
    };


    /**
     * Whether a matrix a program is setting is the one already there, bit for
     * bit: a zero's sign is a different matrix to read back.
     *
     * @param {Float32Array} held @param {ArrayLike<number>} given
     */
    const sameMatrix = (held, given)=>{
        for (let at = 0; at < 16; at++)
        {
            const value = given[at];
            if (held[at] !== value || (value === 0 && 1 / held[at] !== 1 / value))
            {
                return false;
            }
        }
        return true;
    };

    /** What a block reads and writes. @type {ValueView} */
    const view = {
        get renderStates(){
            return renderStates;
        },
        stageStates: stageStatesFor,
        get transforms(){
            return transforms;
        },
        get lights(){
            return lights;
        },
        lightsChanged: ()=>{
            lightsVersion++;
        },
        defaultLight,
        vertexConstants,
        pixelConstants,
        get clipPlanes(){
            return clipPlanes;
        },
        maxClipPlanes: caps.maxUserClipPlanes,
        get material(){
            return copyMaterial(material);
        },
        set material(value){
            writeMaterial(material, value);
            materialVersion++;
        },
        get viewport(){
            return viewport;
        },
        set viewport(value){
            viewport = value;
        },
        get scissor(){
            return { ...scissor };
        },
        set scissor(value){
            scissor = { ...value };
        },
        get nPatchMode(){
            return nPatchMode;
        },
        set nPatchMode(value){
            nPatchMode = value;
        },
    };

    /**
     * Constants set while a state block records. Apart, as its closures would have every set make
     * the scope they read.
     *
     * @param {Map<number, any>} map @param {'floats' | 'ints' | 'bools'} which
     * @param {number} start @param {ArrayLike<number>} values @param {number} n
     */
    const recordConstants = (map, which, start, values, n)=>{
        const width = which === 'bools' ? 1 : 4;
        for (let register = 0; register < n; register++)
        {
            const at = register * width;
            if (which === 'floats')
            {
                const floats = new Float32Array(4);
                copyFloats(floats, 0, values, at, 4);
                map.set(start + register, floats);
            }
            else if (which === 'ints')
            {
                map.set(start + register, Int32Array.from({ length: 4 }, (_, i)=>values[at + i]));
            }
            else
            {
                map.set(start + register, values[at] ? 1 : 0);
            }
        }
    };

    /**
     * @param {import('./shader.js').ConstantFile} file
     * @param {'floats' | 'ints' | 'bools'} which
     * @param {number} start @param {ArrayLike<number>} values @param {number} n
     * @param {'vertexConstantsF' | 'vertexConstantsI' | 'vertexConstantsB' | 'pixelConstantsF'
     *     | 'pixelConstantsI' | 'pixelConstantsB'} recorded  the recording's map, by name: a
     *     function picking it, made per call, was an allocation on every set
     */
    const setConstants = (file, which, start, values, n, recorded)=>{
        const width = which === 'bools' ? 1 : 4;
        const limit = file[which].length / width;
        if (!values || start < 0 || n < 0 || start + n > limit)
        {
            if (file === vertexConstants && values && start >= 0 && n >= 0)
            {
                of.pastHardware();
            }
            return D3DERR_INVALIDCALL;
        }
        if (!recording)
        {
            return which === 'floats'
                ? file.setF(start, values, n)
                : which === 'ints' ? file.setI(start, values, n) : file.setB(start, values, n);
        }
        recordConstants(recording[recorded], which, start, values, n);
        return D3D_OK;
    };

    /**
     * The viewport and the scissor are all of a target, so that one left over from a smaller
     * target cannot stay latched.
     *
     * @param {number} width @param {number} height @param {boolean} [keepsDepth]  the depth
     *     range stays what it was
     */
    const wholeOf = (width, height, keepsDepth = false)=>{
        const { minDepth, maxDepth } = viewport.rect;
        viewport = keepsDepth ? viewportState({ x: 0, y: 0, width, height, minDepth, maxDepth })
            : wholeTarget(width, height);
        scissor.left = scissor.top = 0;
        scissor.right = width;
        scissor.bottom = height;
        marks.viewport.raise();
    };

    const reset = ()=>{
        renderStates = createDefaultRenderStates({
            enableAutoDepthStencil: of.present().enableAutoDepthStencil === true,
            maxPointSize: caps.maxPointSize,
        });
        lights = new Map();
        lightsVersion++;
        stageStates.length = 0;
        transforms = new Map();
        writeMaterial(material, defaultMaterial());
        materialVersion++;
        clipPlanes = new Map();
        nPatchMode = 0;
        vertexConstants.clear();
        pixelConstants.clear();
    };
    /** @param {ValueRecord} record @returns {import('./stateblock.js').ValueBlock} */
    const blockOf = record=>({
        record,
        capture: ()=>captureValues(record, view),
        apply: ()=>applyValues(record, view),
        letGo(){},
        get holds(){
            return {
                renderStates: record.renderStates.keys(),
                transforms: record.transforms.keys(),
                stageStates: record.stageStates.keys(),
                viewport: Boolean(record.viewport),
                scissor: Boolean(record.scissor),
                samplerStates: record.samplerStates.keys(),
            };
        },
    });

    const now = {
        get renderStates(){
            return renderStates;
        },
        stageStates: stageStatesFor,
        vertexConstants,
        pixelConstants,
        get transforms(){
            return transforms;
        },
        get lights(){
            return lights;
        },
        get lightsVersion(){
            return lightsVersion;
        },
        get clipPlanes(){
            return clipPlanes;
        },
        get material(){
            return material;
        },
        get materialVersion(){
            return materialVersion;
        },
        get viewport(){
            return viewport;
        },
        get scissor(){
            return scissor;
        },
    };

    const methods = {
        /**
         * @param {number} state
         * @param {number} value
         */
        SetRenderState(state, value){
            if (!renderStates.has(state))
            {
                return D3DERR_INVALIDCALL;
            }
            // A program sets the value already there constantly; doing nothing
            // keeps a renderer's preparation of the state it already has.
            if (!recording && renderStates.get(state) === unsignedOf(value))
            {
                return D3D_OK;
            }
            if (recording)
            {
                recording.renderStates.set(state, unsignedOf(value));
                return D3D_OK;
            }
            renderStates.set(state, unsignedOf(value));
            marks.states.raise();
            return D3D_OK;
        },

        /**
         * @param {number} state
         * @param {{ value?: number }} out
         */
        GetRenderState(state, out){
            if (!renderStates.has(state))
            {
                return D3DERR_INVALIDCALL;
            }
            out.value = renderStates.get(state);
            return D3D_OK;
        },

        /**
         * @param {number} index
         * @param {Light} light
         */
        SetLight(index, light){
            if (!light)
            {
                return D3DERR_INVALIDCALL;
            }
            // Set again with what it holds, as a program that sets its lights
            // before every model does: observably nothing, and a new version
            // would have every draw after it name its state again.
            if (recording)
            {
                const held = recording.lights.get(index);
                recording.lights.set(index,
                    { light: copyLight(light), enabled: held?.enabled ?? false });
                return D3D_OK;
            }
            const existing = lights.get(index);
            if (existing && sameLight(existing.light, light))
            {
                return D3D_OK;
            }
            const type = existing?.light.Type;
            if (existing)
            {
                writeLight(existing.light, light);
            }
            else
            {
                lights.set(index, { light: copyLight(light), enabled: false });
            }
            lightsVersion++;
            // A draw's preparation is shaped by a light's type, and packs its
            // values into the block for each draw by `lightsVersion`: a light
            // that moves keeps the preparation it had.
            if (type !== light.Type)
            {
                marks.fixed.raise();
            }
            return D3D_OK;
        },

        /**
         * @param {number} index
         * @param {{ light?: Light }} out
         *        Untouched when the index was never written: there is no default
         *        to report, and inventing one hides the failure.
         */
        GetLight(index, out){
            const record = lights.get(index);
            if (!record)
            {
                return D3DERR_INVALIDCALL;
            }
            out.light = copyLight(record.light);
            return D3D_OK;
        },

        /**
         * Enabling an index that was never written brings a light into
         * existence, so the read that follows succeeds.
         *
         * @param {number} index
         * @param {boolean} enable
         */
        LightEnable(index, enable){
            if (!recording && lights.get(index)?.enabled === (enable === true))
            {
                return D3D_OK;
            }
            if (recording)
            {
                const held = recording.lights.get(index);
                recording.lights.set(index,
                    { light: held?.light ?? null, enabled: enable === true });
                return D3D_OK;
            }
            const record = lights.get(index) ?? { light: defaultLight(), enabled: false };
            record.enabled = enable === true;
            lights.set(index, record);
            lightsVersion++;
            marks.fixed.raise();
            return D3D_OK;
        },

        /**
         * @param {number} index
         * @param {{ enabled?: number }} out
         */
        GetLightEnable(index, out){
            const record = lights.get(index);
            if (!record)
            {
                return D3DERR_INVALIDCALL;
            }
            out.enabled = record.enabled ? LIGHT_ENABLED : 0;
            return D3D_OK;
        },

        /**
         * A type outside this version's list is accepted and ignored, which is
         * what the runtime does with one; a stage past the last is refused.
         *
         * @param {number} stage
         * @param {number} type   D3DTSS, as Direct3D 9 numbers them
         * @param {number} value
         */
        SetTextureStageState(stage, type, value){
            if (stage < 0 || stage >= STAGE_COUNT)
            {
                return D3DERR_INVALIDCALL;
            }
            if (!STAGE_STATE_TYPES.has(type))
            {
                return D3D_OK;
            }
            if (!recording && stageStatesFor(stage).get(type) === unsignedOf(value))
            {
                return D3D_OK;
            }
            if (recording)
            {
                recording.stageStates.set((stage << 8) | type, unsignedOf(value));
                return D3D_OK;
            }
            stageStatesFor(stage).set(type, unsignedOf(value));
            marks.states.raise();
            return D3D_OK;
        },

        /**
         * @param {number} stage
         * @param {number} type   D3DTSS
         * @param {{ value?: number }} out
         */
        GetTextureStageState(stage, type, out){
            if (stage < 0 || stage >= STAGE_COUNT)
            {
                return D3DERR_INVALIDCALL;
            }
            if (!STAGE_STATE_TYPES.has(type))
            {
                return D3D_OK;
            }
            out.value = stageStatesFor(stage).get(type) ?? 0;
            return D3D_OK;
        },

        /**
         * @param {number} sampler
         * @param {number} type   D3DSAMP
         * @param {number} value
         */
        SetSamplerState(sampler, type, value){
            if (!isSampler(sampler) || !SAMPLER_STATE_TYPES.has(type))
            {
                return D3DERR_INVALIDCALL;
            }
            if (!recording
                && stageStatesFor(sampler).get(SAMPLER_STATE_KEY[type]) === unsignedOf(value))
            {
                return D3D_OK;
            }
            if (recording)
            {
                recording.samplerStates.set((sampler << 8) | type, unsignedOf(value));
                return D3D_OK;
            }
            stageStatesFor(sampler).set(SAMPLER_STATE_KEY[type], unsignedOf(value));
            marks.states.raise();
            return D3D_OK;
        },

        /**
         * @param {number} sampler
         * @param {number} type   D3DSAMP
         * @param {{ value?: number }} out
         */
        GetSamplerState(sampler, type, out){
            if (!isSampler(sampler) || !SAMPLER_STATE_TYPES.has(type))
            {
                return D3DERR_INVALIDCALL;
            }
            out.value = stageStatesFor(sampler).get(SAMPLER_STATE_KEY[type]) ?? 0;
            return D3D_OK;
        },

        /**
         * @param {number} type      D3DTS
         * @param {ArrayLike<number>} matrix  Sixteen floats, row-major as D3DMATRIX lays them.
         */
        SetTransform(type, matrix){
            if (!matrix || matrix.length !== 16)
            {
                return D3DERR_INVALIDCALL;
            }
            if (recording)
            {
                recording.transforms.set(type, new Float32Array(matrix));
                return D3D_OK;
            }
            // Setting the matrix already there is nothing, as for every other
            // state. The world moves before most draws, and the renderer
            // reads it afresh on every draw rather than by the version; nothing
            // keeps the matrix the device holds past the call that reads it
            // -- a state block, GetTransform and the renderer copy it -- so a
            // new world is written over it rather than made.
            const held = transforms.get(type);
            if (held && sameMatrix(held, matrix))
            {
                return D3D_OK;
            }
            if (type === D3DTS.WORLD && held)
            {
                held.set(matrix);
                return D3D_OK;
            }
            transforms.set(type, new Float32Array(matrix));
            if (type !== D3DTS.WORLD)
            {
                marks.fixed.raise();
            }
            return D3D_OK;
        },

        /**
         * @param {number} type
         * @param {{ matrix?: ArrayLike<number>, borrow?: boolean }} out
         *        A type never written reads back as the identity, which is what
         *        an untouched transform is, rather than as a failure.
         */
        GetTransform(type, out){
            // A seam consumes the read-only matrix before returning to the program.
            const matrix = transforms.get(type) ?? IDENTITY;
            out.matrix = out.borrow ? matrix : new Float32Array(matrix);
            return D3D_OK;
        },

        /**
         * The given matrix times the current one, as Direct3D documents it
         * ("pMatrix times" the state) and Wine computes it: the given matrix
         * is applied first, inside what was there.
         *
         * @param {number} type
         * @param {ArrayLike<number>} matrix
         */
        MultiplyTransform(type, matrix){
            if (!matrix || matrix.length !== 16)
            {
                return D3DERR_INVALIDCALL;
            }
            const product = multiplyMatrices(matrix, transforms.get(type) ?? IDENTITY);
            // It goes into the device's own state even while a block
            // records, and the block does not hold it (Wine's
            // test_multiply_transform).
            transforms.set(type, product);
            if (type !== D3DTS.WORLD)
            {
                marks.fixed.raise();
            }
            return D3D_OK;
        },

        /** @param {Material} value */
        SetMaterial(value){
            if (!value)
            {
                return D3DERR_INVALIDCALL;
            }
            if (recording)
            {
                recording.material = copyMaterial(value);
                return D3D_OK;
            }
            if (sameMaterial(material, value))
            {
                return D3D_OK;
            }
            writeMaterial(material, value);
            materialVersion++;
            marks.fixed.raise();
            return D3D_OK;
        },

        /** @param {{ material?: Material }} out */
        GetMaterial(out){
            out.material = copyMaterial(material);
            return D3D_OK;
        },

        /**
         * A plane past the device's last is the last: any index is taken,
         * and every one from MaxUserClipPlanes - 1 up is the same plane
         * (test_clip_planes_limits).
         *
         * @param {number} index
         * @param {ArrayLike<number>} plane  Four floats.
         */
        SetClipPlane(index, plane){
            if (!plane || plane.length !== 4 || caps.maxUserClipPlanes === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            const at = clipPlaneAt(index);
            if (recording)
            {
                recording.clipPlanes.set(at, new Float32Array(plane));
                return D3D_OK;
            }
            const held = clipPlanes.get(at);
            if (held === undefined || !samePlane(held, plane))
            {
                clipPlanes.set(at, new Float32Array(plane));
                marks.fixed.raise();
            }
            return D3D_OK;
        },

        /**
         * @param {number} index
         * @param {{ plane?: Float32Array }} out
         */
        GetClipPlane(index, out){
            if (caps.maxUserClipPlanes === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            out.plane = new Float32Array(clipPlanes.get(clipPlaneAt(index)) ?? NO_PLANE);
            return D3D_OK;
        },

        /**
         * The rectangle is kept as given: a program sets one larger than the
         * target and expects it back, and the clip to the target is the
         * renderer's business at the draw.
         *
         * @param {Rect} rect
         */
        SetScissorRect(rect){
            if (!rect)
            {
                return D3DERR_INVALIDCALL;
            }
            if (recording)
            {
                recording.scissor = { ...rect };
                return D3D_OK;
            }
            scissor.left = rect.left;
            scissor.top = rect.top;
            scissor.right = rect.right;
            scissor.bottom = rect.bottom;
            return D3D_OK;
        },

        /** @param {{ rect?: Rect }} out */
        GetScissorRect(out){
            out.rect = { ...scissor };
            return D3D_OK;
        },

        /**
         * Kept and read back; nothing tessellates. A program that checks the
         * capability block finds no N-patch support and never sets this.
         *
         * @param {number} segments
         */
        SetNPatchMode(segments){
            if (recording)
            {
                recording.nPatchMode = segments;
                return D3D_OK;
            }
            nPatchMode = segments;
            return D3D_OK;
        },

        /** @returns {number} */
        GetNPatchMode(){
            return nPatchMode;
        },

        // The six constant setters and their readers. A set while recording
        // goes into the block one register at a time; a get reads the device.

        /** @param {number} start @param {ArrayLike<number>} values @param {number} n */
        SetVertexShaderConstantF: (start, values, n)=>setConstants(
            vertexConstants, 'floats', start, values, n, 'vertexConstantsF'),
        /** @param {number} start @param {number} n @param {{ values?: Float32Array }} out */
        GetVertexShaderConstantF: (start, n, out)=>vertexConstants.getF(start, n, out),
        /** @param {number} start @param {ArrayLike<number>} values @param {number} n */
        SetVertexShaderConstantI: (start, values, n)=>setConstants(
            vertexConstants, 'ints', start, values, n, 'vertexConstantsI'),
        /** @param {number} start @param {number} n @param {{ values?: Int32Array }} out */
        GetVertexShaderConstantI: (start, n, out)=>vertexConstants.getI(start, n, out),
        /** @param {number} start @param {ArrayLike<number>} values @param {number} n */
        SetVertexShaderConstantB: (start, values, n)=>setConstants(
            vertexConstants, 'bools', start, values, n, 'vertexConstantsB'),
        /** @param {number} start @param {number} n @param {{ values?: Uint32Array }} out */
        GetVertexShaderConstantB: (start, n, out)=>vertexConstants.getB(start, n, out),
        /** @param {number} start @param {ArrayLike<number>} values @param {number} n */
        SetPixelShaderConstantF: (start, values, n)=>setConstants(
            pixelConstants, 'floats', start, values, n, 'pixelConstantsF'),
        /** @param {number} start @param {number} n @param {{ values?: Float32Array }} out */
        GetPixelShaderConstantF: (start, n, out)=>pixelConstants.getF(start, n, out),
        /** @param {number} start @param {ArrayLike<number>} values @param {number} n */
        SetPixelShaderConstantI: (start, values, n)=>setConstants(
            pixelConstants, 'ints', start, values, n, 'pixelConstantsI'),
        /** @param {number} start @param {number} n @param {{ values?: Int32Array }} out */
        GetPixelShaderConstantI: (start, n, out)=>pixelConstants.getI(start, n, out),
        /** @param {number} start @param {ArrayLike<number>} values @param {number} n */
        SetPixelShaderConstantB: (start, values, n)=>setConstants(
            pixelConstants, 'bools', start, values, n, 'pixelConstantsB'),
        /** @param {number} start @param {number} n @param {{ values?: Uint32Array }} out */
        GetPixelShaderConstantB: (start, n, out)=>pixelConstants.getB(start, n, out),

        /**
         * The viewport, both halves of it, which is the whole reason this
         * method does not just keep the rectangle.
         *
         * A viewport is a hardware rectangle *and* the inverse offset and
         * extent the fixed-function vertex stage needs, and the two cancel so
         * that a vertex given in target pixels lands on the pixel it names.
         * Setting only the rectangle leaves pre-transformed vertices in the
         * wrong place; feeding only the constants tears the frame apart. So
         * this device never stores a rectangle: it stores the paired value, and
         * there is no accessor that hands back one half without the other.
         *
         * @param {{ X: number, Y: number, Width: number, Height: number,
         *           MinZ?: number, MaxZ?: number }} value
         */
        SetViewport(value){
            // A viewport may reach past the target: what falls outside it is
            // not drawn, and what falls inside keeps the viewport's mapping.
            // Direct3D 8 refuses the same rectangle; this version takes it.
            if (!value || !(value.Width > 0) || !(value.Height > 0) || value.X < 0 || value.Y < 0)
            {
                of.viewportRefused(value);
                return D3DERR_INVALIDCALL;
            }
            // The same rectangle again keeps the object a renderer names the
            // state by, so the state it names is still the one it has.
            const next = viewportOf(value);
            if (recording)
            {
                recording.viewport = next;
                return D3D_OK;
            }
            if (sameViewport(viewport, next))
            {
                return D3D_OK;
            }
            viewport = next;
            marks.viewport.raise();
            return D3D_OK;
        },

        /** @param {{ viewport?: any, depthWords?: [number, number] }} out */
        GetViewport(out){
            answerViewport(viewport, out);
            return D3D_OK;
        },
    };
    return { now, methods, reset, wholeOf,
        begin(){
            recording = emptyValues();
        },
        end(){
            const record = /** @type {ValueRecord} */ (recording);
            recording = null;
            return blockOf(record);
        },
        cancel(){
            recording = null;
        },
        /** @param {number} type */
        create(type){
            const record = emptyValues();
            fillValues(record, type, view);
            return blockOf(record);
        },
        letGo(){},
    };
}
