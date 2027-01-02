/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The methods of IDirect3DDevice9 whose whole meaning is state: what one sets another reads back,
 * and a state block records, captures and applies. What a draw reads of it is `now`.
 *
 * A state set while a block is recording goes into the block, not the device. That is this
 * version's rule, and the opposite of Direct3D 8's: a program that turns lighting off between
 * Begin and End reads it back as on until it applies the block.
 */

import { STAGE_COUNT, D3DTS } from '../d3d8/constants.js';
import { IDENTITY, multiplyMatrices } from '../d3d8/matrix.js';
import {
    LIGHT_ENABLED, answerViewport, copyLight, copyMaterial, createViewports, sameLight,
    sameMaterial, samePlane, sameViewport, writeLight, writeMaterial,
} from '../d3d8/state-values.js';
import { createDefaultStageStates } from '../d3d8/stagestates.js';
import { fullTarget, viewportState, wholeTarget } from '../webgpu/internal/viewport.js';
import { copyFloats } from '../../../system/floats.js';
import { unsignedOf } from '../../../system/kept-numbers.js';
import {
    D3DERR_INVALIDCALL, D3DLIGHTTYPE, D3DPOOL, D3D_OK, STREAMSOURCE_INDEXEDDATA,
    STREAMSOURCE_INSTANCEDATA,
} from './constants.js';
import { MAX_STREAMS, createVertexDeclaration, elementsOfFvf } from './declaration.js';
import { createDefaultRenderStates } from './renderstates.js';
import { BindingMap, HeldBindings, rebound } from './resources.js';
import { CONSTANT_FILE, createConstantFile } from './shader.js';
import {
    D3DSBT, applyRecord, captureRecord, createStateBlock, emptyRecord, fillRecord,
} from './stateblock.js';
import {
    D3DSAMP, D3DTSS9, SAMPLER_STATE_KEY, addDirect3D9StageDefaults, isSampler,
} from './samplerstates.js';

/** @typedef {import('./device.js').Light} Light */
/** @typedef {import('./device.js').Material} Material */
/** @typedef {import('./device.js').Rect} Rect */
/** @typedef {import('./resources.js').ReferenceCount} ReferenceCount */

/** A clip plane never set. */
const NO_PLANE = new Float32Array(4);
/** No declaration bound: neither one nor a format it was made from. */
const NO_DECLARATION = Object.freeze({ declaration: null, fvf: 0 });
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

/**
 * @typedef {Object} StatesOf  what the states are of
 * @property {import('./device.js').DeviceCaps} caps
 * @property {() => import('./validity.js').PresentParameters} present
 * @property {import('../d3d8/draw-marks.js').DrawMarks} marks  what of the state changed, raised
 *     where a value differs
 * @property {boolean} extended  a software device's vertex constants past the hardware's are kept
 * @property {boolean} software  the device processes vertices in software, or may
 * @property {(pool?: number, onGone?: () => void, bytes?: number) => ReferenceCount} explicitCount
 * @property {() => ReferenceCount} implicitCount
 * @property {(resource: any, what: string) => any} handOut  a bound resource as a getter answers it
 * @property {(key: string, detail: string) => void} report
 * @property {() => void} settle  makes what a command ring still owes the states
 * @property {() => void} shaderChanged  another vertex shader is bound
 */

/** @param {StatesOf} of */
export function createStates(of){
    const { caps, marks, explicitCount, implicitCount, handOut, report } = of;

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

    /**
     * The vertex layout: a declaration, and the format it was made from when
     * SetFVF made it. Both null and zero means nothing is set.
     *
     * @type {{ declaration: any, fvf: number }}
     */
    let vertexDeclaration = NO_DECLARATION;
    /**
     * The declarations SetFVF has made, one per format, so that setting the
     * same format twice hands back the same object.
     *
     * @type {Map<number, any>}
     */
    const fvfDeclarations = new Map();
    /** How often a binding moved that no table of them counts (`ringState`). */
    let bindingMoves = 0;
    /** @type {any} */
    let vertexShader = null;
    /** @type {any} */
    let pixelShader = null;
    const vertexConstants = createConstantFile(of.extended
        && of.software
        ? { ...CONSTANT_FILE.vertex, floats: 2048 } : CONSTANT_FILE.vertex);
    const pixelConstants = createConstantFile(CONSTANT_FILE.pixel);

    /** @type {BindingMap<{ buffer: any, offset: number, stride: number }>} */
    const streams = new BindingMap();
    /** @type {Map<number, number>} */
    const streamFrequencies = new Map();
    /** Each held while a sampler binds it. @type {HeldBindings} */
    const textures = new HeldBindings();
    /** @type {any} */
    let indices = null;

    /** @type {import('./stateblock.js').StateBlockRecord | null} */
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

    /** @param {number} index */
    const stream = index=>{
        const existing = streams.get(index);
        if (existing)
        {
            return existing;
        }
        const record = { buffer: null, offset: 0, stride: 0 };
        streams.set(index, record);
        return record;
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

    /**
     * The device's state as a block reads and writes it.
     *
     * @type {import('./stateblock.js').StateView}
     */
    const view = {
        get renderStates(){
            return renderStates;
        },
        stageStates: stageStatesFor,
        textures,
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
        streams,
        streamFrequencies,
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
        get vertexDeclaration(){
            return vertexDeclaration;
        },
        set vertexDeclaration(value){
            bindDeclaration(value);
        },
        get vertexShader(){
            return vertexShader;
        },
        set vertexShader(value){
            if (vertexShader !== value)
            {
                of.shaderChanged();
            }
            bindingMoves++;
            vertexShader = rebound(vertexShader, value);
        },
        get pixelShader(){
            return pixelShader;
        },
        set pixelShader(value){
            bindingMoves++;
            pixelShader = rebound(pixelShader, value);
        },
        get indices(){
            return indices;
        },
        set indices(value){
            bindingMoves++;
            indices = rebound(indices, value);
        },
        get nPatchMode(){
            return nPatchMode;
        },
        set nPatchMode(value){
            nPatchMode = value;
        },
    };

    /** Bound, and held as the shaders are. @param {{ declaration: any, fvf: number }} next */
    const bindDeclaration = next=>{
        bindingMoves++;
        rebound(vertexDeclaration.declaration, next.declaration);
        vertexDeclaration = next;
    };
    /** The format of what is bound, one the program's own declaration never says it has. */
    const boundFormat = ()=>vertexDeclaration.fvf
        || (vertexDeclaration.declaration?.reportedFvf ?? 0);

    const unbindShaders = ()=>{
        bindDeclaration(NO_DECLARATION);
        bindingMoves++;
        vertexShader = rebound(vertexShader, null);
        pixelShader = rebound(pixelShader, null);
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
            if (file === vertexConstants && of.software
                && values && start >= 0 && n >= 0)
            {
                report('swvp-constants', 'vertex shader constants past the hardware\'s were set'
                    + ' on a software-processing device, which has 8192 on Windows: refused'
                    + ' (decision A86)');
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

    /** @param {import('./stateblock.js').StateBlockRecord} record */
    const makeStateBlock = record=>createStateBlock({
        record,
        // cold: with the block and its record, some hundreds of values.
        count: explicitCount(D3DPOOL.MANAGED, ()=>record.letGo()),
        // Neither is legal while another block is recording.
        capture: ()=>{
            of.settle();
            if (recording)
            {
                return D3DERR_INVALIDCALL;
            }
            captureRecord(record, view, { keepOffsets: true });
            return D3D_OK;
        },
        apply: ()=>{
            of.settle();
            if (recording)
            {
                return D3DERR_INVALIDCALL;
            }
            applyRecord(record, view);
            marks.raiseAll();
            return D3D_OK;
        },
    });

    const unbindIndices = ()=>{
        bindingMoves++;
        indices = rebound(indices, null);
    };

    /** Lets go of what is bound and of a block being recorded, as the device's end does. */
    const letGo = ()=>{
        textures.clear();
        streams.clear();
        unbindIndices();
        unbindShaders();
        cancel();
    };
    /** No block is recorded any more. */
    const cancel = ()=>{
        recording?.letGo();
        recording = null;
    };
    /** Everything as a new device has it, but the viewport and the scissor. */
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
        streamFrequencies.clear();
        letGo();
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
    /**
     * Stream zero is left without its buffer, as by a draw from the program's own memory.
     *
     * @param {boolean} keepsPlace  its offset and stride stay
     */
    const unbindStreamZero = keepsPlace=>{
        const zero = stream(0);
        bindingMoves++;
        zero.buffer = rebound(zero.buffer, null);
        if (!keepsPlace)
        {
            zero.offset = 0;
            zero.stride = 0;
        }
    };

    /** What is set and bound now, for a draw: live, and nobody's to write but the methods'. */
    const now = {
        get renderStates(){
            return renderStates;
        },
        stageStates: stageStatesFor,
        textures,
        streams,
        streamAt: stream,
        streamFrequencies,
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
        get indices(){
            return indices;
        },
        get vertexDeclaration(){
            return vertexDeclaration;
        },
        get vertexShader(){
            return vertexShader;
        },
        get pixelShader(){
            return pixelShader;
        },
        /** The format of what is bound, one the program's own declaration never says it has. */
        get format(){
            return boundFormat();
        },
        get recording(){
            return recording !== null;
        },
        /** How often a binding moved that no table of them counts. */
        get moves(){
            return bindingMoves;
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
         * @param {number} stage
         * @param {any} texture
         */
        SetTexture(stage, texture){
            if (stage < 0 || (stage >= STAGE_COUNT && !isSampler(stage)))
            {
                return D3DERR_INVALIDCALL;
            }
            if (!recording && (textures.get(stage) ?? null) === (texture ?? null))
            {
                return D3D_OK;
            }
            if (recording)
            {
                recording.textures.set(stage, texture ?? null);
                return D3D_OK;
            }
            if (texture)
            {
                textures.set(stage, texture);
            }
            else
            {
                textures.delete(stage);
            }
            marks.textures.raise();
            return D3D_OK;
        },

        /**
         * @param {number} stage
         * @param {{ texture?: any }} out
         */
        GetTexture(stage, out){
            if (stage < 0 || (stage >= STAGE_COUNT && !isSampler(stage)))
            {
                return D3DERR_INVALIDCALL;
            }
            out.texture = handOut(textures.get(stage) ?? null, 'GetTexture');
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

        /**
         * The vertex format: in this version a declaration made from it, so
         * that a program reading the declaration back gets one. Zero is
         * accepted and does nothing, which is what the runtime does with it.
         *
         * @param {number} value
         */
        SetFVF(value){
            const fvf = value >>> 0;
            // Set again as well: its routine leaves the declaration for the host to say.
            bindingMoves++;
            if (fvf === 0)
            {
                return D3D_OK;
            }
            let declaration = fvfDeclarations.get(fvf);
            if (!declaration)
            {
                const elements = elementsOfFvf(fvf, { asDirect3D9: true });
                if (!elements)
                {
                    return D3DERR_INVALIDCALL;
                }
                // Owned by the device, which holds no reference a program
                // counts: the same object comes back every time, and its count
                // is the program's alone, as an implicit surface's is (Wine's
                // test_fvf_decl_management: three Gets, a count of three).
                declaration = createVertexDeclaration({
                    elements, fvf, count: implicitCount(),
                });
                fvfDeclarations.set(fvf, declaration);
            }
            if (!recording && vertexDeclaration.declaration === declaration)
            {
                return D3D_OK;
            }
            const next = declaration.asBound;
            if (recording)
            {
                recording.vertexDeclaration = next;
                return D3D_OK;
            }
            bindDeclaration(next);
            marks.shaders.raise();
            return D3D_OK;
        },

        /**
         * The format the current declaration was made from. A declaration the
         * program made itself has none, even when its elements describe one.
         *
         * @param {{ fvf?: number }} out
         */
        GetFVF(out){
            out.fvf = boundFormat();
            return D3D_OK;
        },

        /** @param {any} declaration  null unbinds. */
        SetVertexDeclaration(declaration){
            // Set again, it changes nothing a draw reads. A program that sets
            // its declaration before every draw would otherwise move the
            // state's version every draw, and every preparation keyed to it.
            bindingMoves++;
            if (!recording && vertexDeclaration.declaration === (declaration ?? null))
            {
                return D3D_OK;
            }
            const next = declaration?.asBound ?? NO_DECLARATION;
            if (recording)
            {
                recording.vertexDeclaration = next;
                return D3D_OK;
            }
            bindDeclaration(next);
            marks.shaders.raise();
            return D3D_OK;
        },

        /** @param {{ declaration?: any }} out */
        GetVertexDeclaration(out){
            const declaration = vertexDeclaration.declaration;
            if (declaration)
            {
                declaration.addRef();
            }
            out.declaration = declaration;
            return D3D_OK;
        },

        /** @param {any} shader  null unbinds. */
        SetVertexShader(shader){
            if (!recording && vertexShader === (shader ?? null))
            {
                return D3D_OK;
            }
            if (recording)
            {
                recording.vertexShader = shader ?? null;
                return D3D_OK;
            }
            of.shaderChanged();
            bindingMoves++;
            vertexShader = rebound(vertexShader, shader ?? null);
            marks.shaders.raise();
            return D3D_OK;
        },

        /** @param {{ shader?: any }} out */
        GetVertexShader(out){
            if (vertexShader)
            {
                vertexShader.addRef();
            }
            out.shader = vertexShader;
            return D3D_OK;
        },

        /** @param {any} shader */
        SetPixelShader(shader){
            if (!recording && pixelShader === (shader ?? null))
            {
                return D3D_OK;
            }
            if (recording)
            {
                recording.pixelShader = shader ?? null;
                return D3D_OK;
            }
            bindingMoves++;
            pixelShader = rebound(pixelShader, shader ?? null);
            marks.shaders.raise();
            return D3D_OK;
        },

        /** @param {{ shader?: any }} out */
        GetPixelShader(out){
            if (pixelShader)
            {
                pixelShader.addRef();
            }
            out.shader = pixelShader;
            return D3D_OK;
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

        /** @param {any} buffer */
        SetIndices(buffer){
            if (!recording && indices === (buffer ?? null))
            {
                return D3D_OK;
            }
            if (recording)
            {
                recording.indices = buffer ?? null;
                return D3D_OK;
            }
            // Which buffer the indices come from shapes no preparation.
            bindingMoves++;
            indices = rebound(indices, buffer ?? null);
            return D3D_OK;
        },

        /** @param {{ buffer?: any }} out */
        GetIndices(out){
            out.buffer = handOut(indices, 'GetIndices');
            return D3D_OK;
        },

        /**
         * Unbinding leaves the stride and offset where they were. That is not
         * tidiness lost: a program reads them back after unbinding and expects
         * the previous values, so clearing the whole record is a defect.
         *
         * @param {number} index
         * @param {any} buffer
         * @param {number} offset
         * @param {number} stride
         */
        SetStreamSource(index, buffer, offset, stride){
            if (index < 0 || index >= MAX_STREAMS)
            {
                return D3DERR_INVALIDCALL;
            }
            const bound = stream(index);
            if (!recording && bound.buffer === (buffer ?? null)
                && (!buffer || (bound.offset === offset && bound.stride === stride)))
            {
                return D3D_OK;
            }
            if (recording)
            {
                const held = recording.streams.get(index) ?? bound;
                recording.streams.set(index, {
                    buffer: buffer ?? null,
                    offset: buffer ? offset : held.offset,
                    stride: buffer ? stride : held.stride,
                });
                return D3D_OK;
            }
            // Another buffer at the stride the stream had is a binding: a
            // preparation reads the stride, never the buffer. A stream with
            // none is read at a stride of zero, but for the first, whose
            // stride each draw names.
            const sameStride = index === 0 ? !buffer || bound.stride === stride
                : (bound.buffer ? bound.stride : 0) === (buffer ? stride : 0);
            if (!sameStride)
            {
                marks.streams.raise();
            }
            bindingMoves++;
            bound.buffer = rebound(bound.buffer, buffer ?? null);
            if (buffer)
            {
                bound.offset = offset;
                bound.stride = stride;
            }
            return D3D_OK;
        },

        /**
         * @param {number} index
         * @param {{ buffer?: any, offset?: number, stride?: number }} out
         */
        GetStreamSource(index, out){
            if (index < 0 || index >= MAX_STREAMS)
            {
                return D3DERR_INVALIDCALL;
            }
            const record = stream(index);
            out.buffer = handOut(record.buffer, 'GetStreamSource');
            out.offset = record.offset;
            out.stride = record.stride;
            return D3D_OK;
        },

        /**
         * A frequency is a count, or a count with one of two flags; both flags
         * at once is nothing, and instance data on stream zero is refused
         * because that stream carries the geometry.
         *
         * @param {number} index
         * @param {number} frequency
         */
        SetStreamSourceFreq(index, frequency){
            const both = (STREAMSOURCE_INDEXEDDATA | STREAMSOURCE_INSTANCEDATA) >>> 0;
            const flags = (frequency & both) >>> 0;
            const divider = (frequency & ~both) >>> 0;
            // A divider of zero is refused alone and taken with a flag
            // (Wine's d3d9 stream_test: INDEXEDDATA | 0, INSTANCEDATA | 0).
            if (index < 0 || index >= MAX_STREAMS || (divider === 0 && flags === 0)
                || flags === both
                || (index === 0 && flags === STREAMSOURCE_INSTANCEDATA))
            {
                return D3DERR_INVALIDCALL;
            }
            if (recording)
            {
                recording.streamFrequencies.set(index, frequency >>> 0);
                return D3D_OK;
            }
            streamFrequencies.set(index, frequency >>> 0);
            marks.streams.raise();
            return D3D_OK;
        },

        /**
         * @param {number} index
         * @param {{ frequency?: number }} out
         */
        GetStreamSourceFreq(index, out){
            if (index < 0 || index >= MAX_STREAMS)
            {
                return D3DERR_INVALIDCALL;
            }
            out.frequency = streamFrequencies.get(index) ?? 1;
            return D3D_OK;
        },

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
                // Which rectangle: a program that keeps asking draws nowhere.
                report(`viewport:${value?.X},${value?.Y},${value?.Width},${value?.Height}`,
                    `SetViewport refused X=${value?.X} Y=${value?.Y} Width=${value?.Width} Height=${
                        value?.Height}`);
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

        // --- state blocks ---

        BeginStateBlock(){
            if (recording)
            {
                return D3DERR_INVALIDCALL;
            }
            recording = emptyRecord();
            return D3D_OK;
        },

        /**
         * @param {{ block?: any }} out
         *        Untouched when nothing was being recorded: a program tests
         *        the pointer it passed, and leaving it alone is what tells it.
         */
        EndStateBlock(out){
            if (!recording || !out)
            {
                return D3DERR_INVALIDCALL;
            }
            const record = recording;
            recording = null;
            out.block = makeStateBlock(record);
            return D3D_OK;
        },

        /**
         * @param {number} type  D3DSBT
         * @param {{ block?: any }} out
         */
        CreateStateBlock(type, out){
            if (recording || !out || type < D3DSBT.ALL || type > D3DSBT.VERTEXSTATE)
            {
                return D3DERR_INVALIDCALL;
            }
            const record = emptyRecord();
            fillRecord(record, type, view);
            out.block = makeStateBlock(record);
            return D3D_OK;
        },
    };
    return { now, methods, reset, letGo, cancel, wholeOf, unbindStreamZero, unbindIndices };
}
