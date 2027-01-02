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

import { STAGE_COUNT } from '../d3d8/constants.js';
import { E_OUTOFMEMORY } from '../internal/room.js';
import {
    D3DERR_INVALIDCALL, D3DPOOL, D3D_OK, STREAMSOURCE_INDEXEDDATA, STREAMSOURCE_INSTANCEDATA,
} from './constants.js';
import { MAX_STREAMS, createVertexDeclaration, elementsOfFvf } from './declaration.js';
import { BindingMap, HeldBindings, rebound } from './resources.js';
import {
    BoundRecord, D3DSBT, applyBound, captureBound, createStateBlock, fillBound,
} from './stateblock.js';
import { isSampler } from './samplerstates.js';

/** @typedef {import('./resources.js').ReferenceCount} ReferenceCount */

/** No declaration bound: neither one nor a format it was made from. */
const NO_DECLARATION = Object.freeze({ declaration: null, fvf: 0 });

/**
 * @typedef {Object} ValueBlock  what of a state block is values
 * @property {() => void} capture @property {() => void} apply @property {() => void} letGo
 * @property {import('./stateblock.js').ValueRecord} [record]
 * @property {{ renderStates: Iterable<number>, transforms: Iterable<number>,
 *     stageStates: Iterable<number>, samplerStates: Iterable<number>, viewport: boolean,
 *     scissor: boolean }} holds  which it holds of what the guest's own getters read
 */
/** @typedef {ReturnType<typeof import('./values-in-script.js').createValuesInScript>['methods']}
 *     ValueMethods */
/** @typedef {StatesOf & { pastHardware: () => void,
 *     viewportRefused: (value: any) => void }} ValuesOf  `pastHardware` says that a vertex
 *     constant past the hardware's was refused */
/**
 * @typedef {Object} Values  who keeps what is set and is no object: numbers, matrices, lights
 * @property {any} now  read by what draws
 * @property {{ [K in keyof ValueMethods]: (...args: Parameters<ValueMethods[K]>) => number }}
 *     methods  the device's own of them
 * @property {() => void} reset  everything as a new device has it, but the viewport and the scissor
 * @property {(width: number, height: number, keepsDepth?: boolean) => void} wholeOf  the viewport
 *     and the scissor are all of a target
 * @property {() => void} begin  what is set from here is a block's, until `end` or `cancel`
 * @property {() => ValueBlock | null} end  null where there is no room, the block still recorded
 * @property {() => void} cancel
 * @property {(type: number) => ValueBlock | null} create  null where there is no room
 * @property {() => void} letGo
 */
/**
 * @typedef {Object} StatesOf  what the states are of
 * @property {(of: ValuesOf) => Values} values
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
    const { marks, explicitCount, implicitCount, handOut, report } = of;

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
    /** @type {BindingMap<{ buffer: any, offset: number, stride: number }>} */
    const streams = new BindingMap();
    /** @type {Map<number, number>} */
    const streamFrequencies = new Map();
    /** Each held while a sampler binds it. @type {HeldBindings} */
    const textures = new HeldBindings();
    /** @type {any} */
    let indices = null;

    /** What of a block being recorded is a binding. @type {BoundRecord | null} */
    let recording = null;
    const values = of.values({ ...of,
        // Which rectangle: a program that keeps asking draws nowhere.
        viewportRefused: value=>report(
            `viewport:${value?.X},${value?.Y},${value?.Width},${value?.Height}`,
            `SetViewport refused X=${value?.X} Y=${value?.Y} Width=${value?.Width} Height=${
                value?.Height}`),
        pastHardware: ()=>of.software && report('swvp-constants', 'vertex shader constants past'
            + ' the hardware\'s were set on a software-processing device, which has 8192 on'
            + ' Windows: refused (decision A86)') });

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
     * What is bound as a block reads and writes it.
     *
     * @type {import('./stateblock.js').BoundView}
     */
    const view = {
        textures,
        streams,
        streamFrequencies,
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

    /** @param {BoundRecord} bound @param {ValueBlock} held */
    const makeStateBlock = (bound, held)=>createStateBlock({
        bound, values: held,
        // cold: with the block and its record, some hundreds of values.
        count: explicitCount(D3DPOOL.MANAGED, ()=>{
            bound.letGo();
            held.letGo();
        }),
        // Neither is legal while another block is recording.
        capture: ()=>{
            of.settle();
            if (recording)
            {
                return D3DERR_INVALIDCALL;
            }
            captureBound(bound, view, { keepOffsets: true });
            held.capture();
            return D3D_OK;
        },
        apply: ()=>{
            of.settle();
            if (recording)
            {
                return D3DERR_INVALIDCALL;
            }
            applyBound(bound, view);
            held.apply();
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
        values.cancel();
    };
    /** Everything as a new device has it, but the viewport and the scissor. */
    const reset = ()=>{
        values.reset();
        streamFrequencies.clear();
        letGo();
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
        /** The values, as `values` answers them. */
        values: values.now,
        textures,
        streams,
        streamAt: stream,
        streamFrequencies,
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
        ...values.methods,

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

        // --- state blocks ---

        BeginStateBlock(){
            if (recording)
            {
                return D3DERR_INVALIDCALL;
            }
            recording = new BoundRecord();
            values.begin();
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
            const held = values.end();
            if (held === null)
            {
                return E_OUTOFMEMORY;
            }
            const bound = recording;
            recording = null;
            out.block = makeStateBlock(bound, held);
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
            const held = values.create(type);
            if (held === null)
            {
                return E_OUTOFMEMORY;
            }
            const bound = new BoundRecord();
            fillBound(bound, type, view);
            out.block = makeStateBlock(bound, held);
            return D3D_OK;
        },
    };
    return { now, methods, reset, cancel, unbindStreamZero, unbindIndices,
        wholeOf: values.wholeOf,
        letGo(){
            letGo();
            values.letGo();
        } };
}
