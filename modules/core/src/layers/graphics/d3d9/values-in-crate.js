/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The values a program's Direct3D 9 device is set to, kept in the run's memory by the crate
 * (`../d3d-device-rust/`), which decides what each call answers: here are only its arguments.
 */

import { bufferReaching } from '@bottlify/cellar';
import { createViewports, depthWordsOf } from '../d3d8/state-values.js';
import { createD3DDevices } from '../d3d-device-rust/device.js';
import { lightFromDwords, materialOf, putLight, putMaterial } from '../seam/structs.js';
import { copyFloats } from '../../../system/floats.js';
import { D3DERR_INVALIDCALL, D3D_OK } from './constants.js';
import { IDIRECT3DDEVICE9_SLOTS } from './interfaces.js';
import { CONSTANT_FILE, constantLengths } from './shader.js';
import { D3DSBT, statesOfKind } from './stateblock.js';
import { D3DTSS9 } from './samplerstates.js';

/** @type {{ [name: string]: number }} */
const SLOT = {};
IDIRECT3DDEVICE9_SLOTS.forEach(([name], k)=>{
    SLOT[name] = k + 3;
});
/** The states of a stage there are: one that is not is taken, and answers nothing. */
const STAGE_TYPES = new Set(/** @type {number[]} */ (Object.values(D3DTSS9)));
/** IDirect3DStateBlock9's. */
const RELEASE = 2;
const CAPTURE = 4;
const APPLY = 5;
/** A device's state blocks at most: more than the effects of a game have techniques. */
const BLOCKS = 4096;
/** The words its arguments lie in: a file of constants is the longest. */
const ROOM = 4 * CONSTANT_FILE.vertex.floats;
const HIGH = 2 ** 32;

/** What a block holds of what the guest's own getters read, noted as it is recorded. */
const nothingHeld = ()=>
    // cold: once a block recorded.
    ({ renderStates: /** @type {Set<number>} */ (new Set()),
        transforms: /** @type {Set<number>} */ (new Set()),
        lights: /** @type {Set<number>} */ (new Set()),
        stageStates: /** @type {Set<number>} */ (new Set()),
        samplerStates: /** @type {Set<number>} */ (new Set()), viewport: false, scissor: false });

/**
 * @param {import('../../../system/slot-rows.js').Run} run  whose memory they lie in
 * @param {(api: string, detail: string, severity: 'loss') => unknown} [divergence]  told of what
 *     there was no room for
 * @returns {(of: import('./states.js').ValuesOf) => import('./states.js').Values}  for one device
 */
export const valuesInCrate = (run, divergence)=>of=>createValues(run, divergence, of);

/**
 * @param {import('../../../system/slot-rows.js').Run} run
 * @param {((api: string, detail: string, severity: 'loss') => unknown) | undefined} divergence
 * @param {import('./states.js').ValuesOf} of
 * @returns {import('./states.js').Values}
 */
function createValues(run, divergence, of){
    const { caps } = of;
    const engine = createD3DDevices(run, { devices: 1, blocks: BLOCKS,
        divergence });
    const place = run.place(ROOM * 4, { name: 'device' });
    const lo = place >>> 0;
    const hi = Math.floor(place / HIGH);
    const memory = bufferReaching(run.memory, place + ROOM * 4);
    /** @type {Uint32Array} */
    const words = new Uint32Array(memory, place, ROOM);
    /** @type {Int32Array} */
    const ints = new Int32Array(memory, place, ROOM);
    /** @type {Float32Array} */
    const floats = new Float32Array(memory, place, ROOM);
    const lent = floats.subarray(0, 16);
    const depthOf = ()=>(of.present().enableAutoDepthStencil === true ? 1 : 0);
    const { backBufferWidth = 640, backBufferHeight = 480 } = of.present();
    if (engine.create(9, depthOf(), caps.maxPointSize, lo, hi, Math.max(backBufferWidth, 1),
        Math.max(backBufferHeight, 1), caps.maxUserClipPlanes) !== 0)
    {
        throw new Error('Direct3D 9: the device\'s values were not placed');
    }
    const id = words[0];
    const native = engine.native;
    const viewportOf = createViewports();
    /** What the block being recorded holds, null while none is. */
    let noted = /** @type {ReturnType<typeof nothingHeld> | null} */ (null);
    /** The matrices ever set, which a block of everything holds. @type {Set<number>} */
    const matrices = new Set();
    /** And the lights, by index. @type {Set<number>} */
    const lights = new Set();

    const setMatrices = (/** @type {number} */ type)=>void matrices.add(type);
    const setLights = (/** @type {number} */ index)=>void lights.add(index);

    /** A call whose arguments are numbers. @param {string} name @param {number} [a]
     * @param {number} [b] @param {number} [c] */
    const call = (name, a = 0, b = 0, c = 0)=>engine.device(id, SLOT[name], a, b, c);
    /** One whose structure lies in the words. @param {string} name @param {number} [a]
     * @param {number} [b] */
    const callAt = (name, a = 0, b = 0)=>engine.device(id, SLOT[name], a, b, 0, lo, hi, ROOM * 4);
    /** One that reads a number back. @param {string} name @param {number} a @param {number} b
     * @param {{ value?: number }} out */
    const valueAt = (name, a, b, out)=>{
        const hr = callAt(name, a, b);
        if (hr === D3D_OK)
        {
            out.value = words[0];
        }
        return hr;
    };
    /** @param {string} name @param {number} type @param {ArrayLike<number>} matrix */
    const setMatrix = (name, type, matrix)=>{
        if (!matrix || matrix.length !== 16)
        {
            return D3DERR_INVALIDCALL;
        }
        copyFloats(floats, 0, matrix);
        return callAt(name, type);
    };
    /** @param {string} name @param {'floats' | 'ints' | 'bools'} kind */
    const setConstants = (name, kind)=>{
        const width = kind === 'bools' ? 1 : 4;
        /** @param {number} start @param {ArrayLike<number>} values @param {number} n */
        const set = (start, values, n)=>{
            if (!values || start < 0 || n < 0)
            {
                return D3DERR_INVALIDCALL;
            }
            // More than there is room for is more than there are registers, and refused unread.
            const size = Math.min(n * width, ROOM);
            if (kind === 'floats')
            {
                copyFloats(floats, 0, values, 0, size);
            }
            else
            {
                for (let k = 0; k < size; k++)
                {
                    words[k] = values[k];
                }
            }
            const hr = callAt(name, start, n);
            if (hr !== D3D_OK && name.startsWith('SetVertex'))
            {
                of.pastHardware();
            }
            return hr;
        };
        return set;
    };
    /** @template {Float32Array | Int32Array | Uint32Array} T
     * @param {string} name @param {number} width @param {T} from */
    const getConstants = (name, width, from)=>{
        /** @param {number} start @param {number} n @param {{ values?: T }} out */
        const get = (start, n, out)=>{
            const hr = start < 0 || n < 0 ? D3DERR_INVALIDCALL : callAt(name, start, n);
            if (hr === D3D_OK)
            {
                out.values = /** @type {T} */ (from.slice(0, n * width));
            }
            return hr;
        };
        return get;
    };
    /** The viewport as the words it lies in say it. */
    const viewportHere = ()=>
        // cold: asked as it changed, where the guest does not answer it itself.
        ({ X: words[0], Y: words[1], Width: words[2], Height: words[3],
            MinZ: floats[4], MaxZ: floats[5], MinZWord: words[4], MaxZWord: words[5] });
    const scissorHere = ()=>
        // cold: the same.
        ({ left: ints[0], top: ints[1], right: ints[2], bottom: ints[3] });

    const methods = {
        /** @param {number} state @param {number} value */
        SetRenderState(state, value){
            noted?.renderStates.add(state);
            return call('SetRenderState', state, value);
        },
        /** @param {number} state @param {{ value?: number }} out */
        GetRenderState: (state, out)=>valueAt('GetRenderState', state, 0, out),
        /** @param {number} index @param {import('../d3d8/state-values.js').Light} light */
        SetLight(index, light){
            if (!light)
            {
                return D3DERR_INVALIDCALL;
            }
            (noted?.lights ?? lights).add(index);
            putLight(floats, words, light);
            return callAt('SetLight', index);
        },
        /** @param {number} index @param {{ light?: import('../d3d8/state-values.js').Light }} out */
        GetLight(index, out){
            const hr = callAt('GetLight', index);
            if (hr === D3D_OK)
            {
                out.light = lightFromDwords(floats, words);
            }
            return hr;
        },
        /** @param {number} index @param {boolean} enable */
        LightEnable(index, enable){
            (noted?.lights ?? lights).add(index);
            return call('LightEnable', index, enable === true ? 1 : 0);
        },
        /** @param {number} index @param {{ enabled?: number }} out */
        GetLightEnable(index, out){
            const hr = callAt('GetLightEnable', index);
            if (hr === D3D_OK)
            {
                out.enabled = words[0];
            }
            return hr;
        },
        /** @param {number} stage @param {number} type @param {number} value */
        SetTextureStageState(stage, type, value){
            noted?.stageStates.add(stage << 8 | type);
            return call('SetTextureStageState', stage, type, value);
        },
        /** @param {number} stage @param {number} type @param {{ value?: number }} out */
        GetTextureStageState(stage, type, out){
            return STAGE_TYPES.has(type) ? valueAt('GetTextureStageState', stage, type, out)
                : callAt('GetTextureStageState', stage, type);
        },
        /** @param {number} sampler @param {number} type @param {number} value */
        SetSamplerState(sampler, type, value){
            noted?.samplerStates.add(sampler << 8 | type);
            return call('SetSamplerState', sampler, type, value);
        },
        /** @param {number} sampler @param {number} type @param {{ value?: number }} out */
        GetSamplerState: (sampler, type, out)=>valueAt('GetSamplerState', sampler, type, out),
        /** @param {number} type @param {ArrayLike<number>} matrix */
        SetTransform(type, matrix){
            (noted?.transforms ?? matrices).add(type);
            return setMatrix('SetTransform', type, matrix);
        },
        /** @param {number} type
         * @param {{ matrix?: ArrayLike<number>, borrow?: boolean }} out  `borrow`: it is read
         *     before the next call */
        GetTransform(type, out){
            const hr = callAt('GetTransform', type);
            out.matrix = out.borrow ? lent : floats.slice(0, 16);
            return hr;
        },
        /** @param {number} type @param {ArrayLike<number>} matrix */
        MultiplyTransform(type, matrix){
            matrices.add(type);
            return setMatrix('MultiplyTransform', type, matrix);
        },
        /** @param {import('../d3d8/state-values.js').Material} value */
        SetMaterial(value){
            if (!value)
            {
                return D3DERR_INVALIDCALL;
            }
            putMaterial(floats, value);
            return callAt('SetMaterial');
        },
        /** @param {{ material?: import('../d3d8/state-values.js').Material }} out */
        GetMaterial(out){
            const hr = callAt('GetMaterial');
            out.material = materialOf(floats);
            return hr;
        },
        /** @param {number} index @param {ArrayLike<number>} plane */
        SetClipPlane(index, plane){
            if (!plane || plane.length !== 4)
            {
                return D3DERR_INVALIDCALL;
            }
            copyFloats(floats, 0, plane);
            return callAt('SetClipPlane', index);
        },
        /** @param {number} index @param {{ plane?: Float32Array }} out */
        GetClipPlane(index, out){
            const hr = callAt('GetClipPlane', index);
            if (hr === D3D_OK)
            {
                out.plane = floats.slice(0, 4);
            }
            return hr;
        },
        /** @param {import('./states.js').Rect} rect */
        SetScissorRect(rect){
            if (!rect)
            {
                return D3DERR_INVALIDCALL;
            }
            if (noted)
            {
                noted.scissor = true;
            }
            ints[0] = rect.left;
            ints[1] = rect.top;
            ints[2] = rect.right;
            ints[3] = rect.bottom;
            return callAt('SetScissorRect');
        },
        /** @param {{ rect?: import('./states.js').Rect }} out */
        GetScissorRect(out){
            const hr = callAt('GetScissorRect');
            out.rect = scissorHere();
            return hr;
        },
        /** @param {number} segments */
        SetNPatchMode(segments){
            floats[0] = segments;
            return call('SetNPatchMode', words[0]);
        },
        /** @returns {number} */
        GetNPatchMode(){
            callAt('GetNPatchMode');
            return floats[0];
        },
        SetVertexShaderConstantF: setConstants('SetVertexShaderConstantF', 'floats'),
        GetVertexShaderConstantF: getConstants('GetVertexShaderConstantF', 4, floats),
        SetVertexShaderConstantI: setConstants('SetVertexShaderConstantI', 'ints'),
        GetVertexShaderConstantI: getConstants('GetVertexShaderConstantI', 4, ints),
        SetVertexShaderConstantB: setConstants('SetVertexShaderConstantB', 'bools'),
        GetVertexShaderConstantB: getConstants('GetVertexShaderConstantB', 1, words),
        SetPixelShaderConstantF: setConstants('SetPixelShaderConstantF', 'floats'),
        GetPixelShaderConstantF: getConstants('GetPixelShaderConstantF', 4, floats),
        SetPixelShaderConstantI: setConstants('SetPixelShaderConstantI', 'ints'),
        GetPixelShaderConstantI: getConstants('GetPixelShaderConstantI', 4, ints),
        SetPixelShaderConstantB: setConstants('SetPixelShaderConstantB', 'bools'),
        GetPixelShaderConstantB: getConstants('GetPixelShaderConstantB', 1, words),
        /** @param {{ X: number, Y: number, Width: number, Height: number, MinZ?: number,
         *     MaxZ?: number }} value */
        SetViewport(value){
            let hr = D3DERR_INVALIDCALL;
            if (value && value.X >= 0 && value.Y >= 0)
            {
                words[0] = value.X;
                words[1] = value.Y;
                words[2] = value.Width;
                words[3] = value.Height;
                words.set(depthWordsOf(value), 4);
                hr = callAt('SetViewport');
            }
            if (hr !== D3D_OK)
            {
                of.viewportRefused(value);
            }
            else if (noted)
            {
                noted.viewport = true;
            }
            return hr;
        },
        /** @param {{ viewport?: any, depthWords?: [number, number] }} out */
        GetViewport(out){
            const hr = callAt('GetViewport');
            const { MinZWord, MaxZWord, ...viewport } = viewportHere();
            out.viewport = viewport;
            out.depthWords = [MinZWord, MaxZWord];
            return hr;
        },
    };

    /** A Map's reader of a state by its number. @param {(key: number) => number} read */
    const createReader = read=>({ get: read });
    /** @param {string} name @param {number} a @param {number} [b] */
    const valueOf = (name, a, b = 0)=>(callAt(name, a, b) === D3D_OK ? words[0] : undefined);
    const stages = Array.from({ length: 8 }, (_, stage)=>createReader(
        // cold: eight a device.
        type=>/** @type {number} */ (valueOf('GetTextureStageState', stage, type))));
    const now = {
        // cold: once a device, as the next.
        renderStates: createReader(state=>/** @type {number} */ (valueOf('GetRenderState', state))),
        stageStates: (/** @type {number} */ stage)=>stages[stage],
        // What vertices processed into a buffer of the program's are made by (`process.js`).
        transforms: { get(/** @type {number} */ type){
            callAt('GetTransform', type);
            return floats.slice(0, 16);
        } },
        get material(){
            callAt('GetMaterial');
            return materialOf(floats);
        },
        get lights(){
            /** @type {Map<number, { light: import('../d3d8/state-values.js').Light, enabled: boolean }>} */
            // cold: as a program has vertices processed.
            const all = new Map();
            // cold: the same.
            lights.forEach(index=>{
                if (callAt('GetLightEnable', index) === D3D_OK)
                {
                    const enabled = words[0] !== 0;
                    callAt('GetLight', index);
                    all.set(index, { enabled, light: lightFromDwords(floats, words) });
                }
            });
            return all;
        },
        // How many there are is all that is read of them here.
        vertexConstants: constantLengths(CONSTANT_FILE.vertex),
        pixelConstants: constantLengths(CONSTANT_FILE.pixel),
        get viewport(){
            callAt('GetViewport');
            return viewportOf(viewportHere());
        },
        get scissor(){
            callAt('GetScissorRect');
            return scissorHere();
        },
    };

    /** @param {ReturnType<typeof nothingHeld>} holds @param {number} number
     * @returns {import('./stateblock.js').ValueBlock} */
    const createBlock = (holds, number)=>({ holds,
        capture: ()=>void engine.block(id, number, CAPTURE),
        apply(){
            holds.transforms.forEach(setMatrices);
            holds.lights.forEach(setLights);
            engine.block(id, number, APPLY);
        },
        // A block that held the device last goes after it, with all that was the device's.
        letGo: ()=>void (engine.head !== 0 && engine.block(id, number, RELEASE)) });
    /** @param {ReturnType<typeof nothingHeld>} holds @param {string} name @param {number} type
     * @returns {import('./stateblock.js').ValueBlock | null} */
    const made = (holds, name, type)=>
        (callAt(name, type) === D3D_OK ? createBlock(holds, words[0]) : null);
    return { now, methods,
        reset(){
            // cold: a device's reset.
            matrices.clear();
            // cold: the same.
            lights.clear();
            native.reset_values(engine.head, id, depthOf());
        },
        wholeOf: (width, height, keepsDepth = false)=>
            void native.whole_view(engine.head, id, width, height, keepsDepth ? 1 : 0),
        begin(){
            call('BeginStateBlock');
            noted = nothingHeld();
        },
        end(){
            const block = made(/** @type {ReturnType<typeof nothingHeld>} */ (noted),
                'EndStateBlock', 0);
            noted = block === null ? noted : null;
            return block;
        },
        cancel(){
            noted = null;
            native.cancel_block(engine.head, id);
        },
        create(type){
            // cold: once a block made.
            const all = type === D3DSBT.ALL;
            const { renderStates, stageStates, samplerStates } = statesOfKind(type);
            return made({ renderStates, stageStates: new Set(stageStates),
                samplerStates: new Set(samplerStates), transforms: new Set(all ? matrices : []),
                lights: new Set(type === D3DSBT.PIXELSTATE ? [] : lights),
                viewport: all, scissor: all }, 'CreateStateBlock', type);
        },
        letGo(){
            engine.dispose();
            run.give(place);
        } };
}
