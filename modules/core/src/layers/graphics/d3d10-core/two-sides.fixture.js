/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * One program of Direct3D 10 on two devices, each over a recording GPU of its own: the device in
 * JavaScript and the core in Rust. Both are made the same objects, by number, and given the same
 * records of a command ring, the objects in them named by those numbers.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { utf8 } from '../../../system/text.js';
import { deviceRooms, testScratch } from '../../cache/testing.fixture.js';
import { D3D10_COMMANDS } from '../d3d10/commands.js';
import { D3D10_DRIVER_TYPE, D3D10_SDK_VERSION, S_OK } from '../d3d10/constants.js';
import { D3D10CreateDevice } from '../d3d10/device.js';
import { NAMES } from '../gpu-core/names.mjs';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { watchDraws } from './drawn.fixture.js';
import { OBJECT, SAID, createDrawing } from './drawing.mjs';

const MODULE = new WebAssembly.Module(readFileSync(new URL('./drawing.wasm', import.meta.url)));

const floatIn = new Float32Array(1);
/** A float's bits. @param {number} value */
export const bits = value=>{
    floatIn[0] = value;
    return new Uint32Array(floatIn.buffer)[0];
};

/** Direct3D's structures of the states, in words, as the program hands them. */
const STRUCTURES = {
    /** @param {any} desc  D3D10_BLEND_DESC1 */
    blend: desc=>[desc.AlphaToCoverageEnable ? 1 : 0, desc.IndependentBlendEnable ? 1 : 0,
        ...desc.RenderTarget.flatMap((/** @type {any} */ one)=>[one.BlendEnable ? 1 : 0,
            one.SrcBlend, one.DestBlend, one.BlendOp, one.SrcBlendAlpha, one.DestBlendAlpha,
            one.BlendOpAlpha, one.RenderTargetWriteMask])],
    /** @param {any} desc  D3D10_DEPTH_STENCIL_DESC */
    depth: desc=>[desc.DepthEnable ? 1 : 0, desc.DepthWriteMask, desc.DepthFunc,
        desc.StencilEnable ? 1 : 0, desc.StencilReadMask | desc.StencilWriteMask << 8,
        ...[desc.FrontFace, desc.BackFace].flatMap(face=>[face.StencilFailOp,
            face.StencilDepthFailOp, face.StencilPassOp, face.StencilFunc])],
    /** @param {any} desc  D3D10_RASTERIZER_DESC */
    raster: desc=>[desc.FillMode, desc.CullMode, desc.FrontCounterClockwise ? 1 : 0,
        desc.DepthBias >>> 0, bits(desc.DepthBiasClamp), bits(desc.SlopeScaledDepthBias),
        desc.DepthClipEnable ? 1 : 0, desc.ScissorEnable ? 1 : 0, 0, 0],
    /** @param {any} desc  D3D10_SAMPLER_DESC */
    sampler: desc=>[desc.Filter, desc.AddressU, desc.AddressV, desc.AddressW,
        bits(desc.MipLODBias), desc.MaxAnisotropy, desc.ComparisonFunc, 0, 0, 0, 0,
        bits(desc.MinLOD), bits(desc.MaxLOD)],
};

/**
 * What is made of a texture's description: its format, and for a view its kind.
 *
 * @typedef {{ name: string, desc: any, format: string, usage: number }} TextureSpec
 * @typedef {{ of: string, desc: any, format?: string, aspect?: string, shape: string,
 *     sampled: string, mip?: number, mips?: number, layer?: number, layers?: number }} ViewSpec
 * @typedef {{ of: string, depth: boolean, desc: any, format: string, mip?: number,
 *     layer?: number, mask?: number, readOnly?: number }} TargetSpec
 * @typedef {ReturnType<typeof inJavaScript>} Side
 */

/** @param {Parameters<typeof createFakeDevice>[0]} options */
function watched(options){
    const gpu = createFakeDevice(options);
    /** @type {Map<any, string>} */
    const names = new Map();
    return { gpu, names, drawn: watchDraws(gpu, texture=>names.get(texture)) };
}

/** @param {{ features: string[], unclips: boolean }} can */
export function inJavaScript(can){
    const { gpu, names, drawn } = watched({ features: can.features });
    /** @type {string[]} */
    const said = [];
    const backend = createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
        presentTo: ()=>{}, now: ()=>0 });
    /** @type {any} */
    const out = {};
    assert.equal(D3D10CreateDevice(null, D3D10_DRIVER_TYPE.HARDWARE, null, 0, D3D10_SDK_VERSION,
        out, { ...deviceRooms(), backend, depthClipControl: can.unclips,
            createSampler: descriptor=>({ kind: 'sampler', descriptor }),
            divergence: (_, detail)=>said.push(detail) }), S_OK);
    const { device } = out;
    /** @type {any[]} */
    const objects = [];
    /** @type {Map<string, any>} */
    const textures = new Map();
    /** @param {number} number @param {string} method @param {any[]} args */
    const made = (number, method, ...args)=>{
        const held = /** @type {any} */ ({});
        assert.equal(device[method](...args, held), S_OK, method);
        objects[number] = held.resource ?? held.view ?? held.shader ?? held.layout ?? held.state;
        return objects[number];
    };
    return {
        gpu, said, drawn,
        /** @param {TextureSpec} spec */
        texture({ name, desc }){
            const from = gpu.calls.length;
            textures.set(name, made(0, 'CreateTexture2D', desc, null));
            const call = gpu.calls.slice(from).find(({ op })=>op === 'createTexture');
            names.set(call.texture, name);
        },
        /** @param {number} number @param {ViewSpec} spec */
        view: (number, { of, desc })=>
            made(number, 'CreateShaderResourceView', textures.get(of), desc),
        /** @param {number} number @param {TargetSpec} spec */
        target: (number, { of, depth, desc })=>made(number, depth ? 'CreateDepthStencilView'
            : 'CreateRenderTargetView', textures.get(of), desc),
        /** @param {number} number @param {Uint8Array} bytes @param {number} bind */
        buffer: (number, bytes, bind)=>made(number, 'CreateBuffer', { ByteWidth: bytes.length,
            Usage: 0, BindFlags: bind, CPUAccessFlags: 0, MiscFlags: 0 }, { pSysMem: bytes }),
        /** @param {number} number @param {Uint8Array} bytes @param {boolean} pixel */
        shader: (number, bytes, pixel)=>made(number, pixel ? 'CreatePixelShader'
            : 'CreateVertexShader', bytes),
        /** @param {number} number @param {any[]} elements @param {Uint8Array} bytes */
        layout: (number, elements, bytes)=>made(number, 'CreateInputLayout', elements, bytes),
        /** @param {number} number @param {any} desc */
        blend: (number, desc)=>made(number, 'CreateBlendState1', desc),
        /** @param {number} number @param {any} desc */
        depth: (number, desc)=>made(number, 'CreateDepthStencilState', desc),
        /** @param {number} number @param {any} desc */
        raster: (number, desc)=>made(number, 'CreateRasterizerState', desc),
        /** @param {number} number @param {any} desc */
        sampler: (number, desc)=>made(number, 'CreateSamplerState', desc),
        /** A part of a buffer written. @param {number} number @param {number} offset
         * @param {Uint8Array} bytes */
        update(number, offset, bytes){
            device.UpdateSubresource(objects[number], 0, { left: offset, top: 0, front: 0,
                right: offset + bytes.length, bottom: 1, back: 1 }, bytes, 0, 0);
        },
        /** @param {Uint32Array} records */
        play(records){
            const bytes = new Uint8Array(records.buffer, records.byteOffset, records.byteLength);
            D3D10_COMMANDS.runCommands(device, bytes, D3D10_COMMANDS.commandObjects(bytes,
                number=>(number && objects[number]) || null), name=>assert.fail(`${name} refused`));
        },
        /** The frame handed to the GPU, and what it drew. */
        async frame(){
            device.Flush();
            await device.idle();
            return drawn();
        },
    };
}

/** @param {{ features: string[], unclips: boolean, floors?: boolean, delay?: number }} can
 * @returns {Side & { drawing: ReturnType<typeof createDrawing> }} */
export function inRust(can){
    const { gpu, names, drawn } = watched({ features: can.features,
        pipelineDelayMs: can.delay });
    /** @type {string[]} */
    const said = [];
    const device = Object.assign(gpu.device, { queue: gpu.queue,
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }) });
    const say = (/** @type {string} */ detail, /** @type {number} */ what)=>
        void said.push(what === SAID.LOST ? `lost: ${detail}` : detail);
    const drawing = createDrawing(MODULE, device, { say, unclips: can.unclips,
        floors: can.floors });
    /** @type {Map<string, { texture: any, number: number, desc: any }>} */
    const textures = new Map();
    /** @param {keyof typeof NAMES} list @param {string} name */
    const named = (list, name)=>{
        const at = /** @type {readonly string[]} */ (NAMES[list]).indexOf(name);
        assert.ok(at >= 0, `${list}: ${name}`);
        return at;
    };
    return /** @type {any} */ ({
        gpu, said, drawn,
        /** @param {TextureSpec} spec */
        texture({ name, desc, format, usage }){
            const texture = gpu.device.createTexture({ format, usage, dimension: '2d',
                size: [desc.Width, desc.Height, desc.ArraySize], mipLevelCount: desc.MipLevels,
                sampleCount: desc.SampleDesc.Count });
            names.set(texture, name);
            textures.set(name, { texture, number: textures.size + 1, desc });
        },
        /** @param {number} number @param {ViewSpec} spec */
        view(number, { of, format, aspect, shape, sampled, mip = 0, mips, layer = 0, layers }){
            const { texture, number: id, desc } = /** @type {any} */ (textures.get(of));
            const [levels, slices] = [mips ?? desc.MipLevels, layers ?? desc.ArraySize];
            const view = texture.createView({ ...format ? { format } : {},
                ...aspect ? { aspect } : {}, dimension: shape, baseMipLevel: mip,
                mipLevelCount: levels, baseArrayLayer: layer, arrayLayerCount: slices });
            drawing.make(OBJECT.VIEW, number, drawing.adopt(number, view),
                named('sampled', sampled), named('viewDimension', shape),
                desc.SampleDesc.Count > 1 ? 1 : 0, aspect === 'stencil-only' ? 1 : 0, id, mip,
                levels, layer, slices);
        },
        /** @param {number} number @param {TargetSpec} spec */
        target(number, { of, format, mip = 0, layer = 0, mask = 15, readOnly = 0 }){
            const { texture, number: id, desc } = /** @type {any} */ (textures.get(of));
            const view = texture.createView({ format, dimension: '2d', baseMipLevel: mip,
                mipLevelCount: 1, baseArrayLayer: layer, arrayLayerCount: 1 });
            drawing.make(OBJECT.TARGET, number, drawing.adopt(number, view),
                named('format', format), Math.max(1, desc.Width >> mip),
                Math.max(1, desc.Height >> mip), desc.SampleDesc.Count, mask, id, mip, 1, layer,
                1, readOnly);
        },
        /** @param {number} number @param {Uint8Array} bytes @param {number} bind */
        buffer(number, bytes, bind){
            drawing.make(OBJECT.BUFFER, number, bytes.length, 0, bind);
            drawing.update(number, 0, bytes);
        },
        /** @param {number} number @param {Uint8Array} bytes */
        shader: (number, bytes)=>drawing.make(OBJECT.SHADER, number, bytes),
        /** @param {number} number @param {any[]} elements */
        layout: (number, elements)=>drawing.make(OBJECT.LAYOUT, number, elements.length,
            ...elements.flatMap(one=>[utf8.encode(one.SemanticName),
                one.SemanticIndex, one.Format, one.InputSlot, one.AlignedByteOffset >>> 0,
                one.InputSlotClass, one.InstanceDataStepRate])),
        /** @param {number} number @param {any} desc */
        blend: (number, desc)=>drawing.make(OBJECT.BLEND, number, ...STRUCTURES.blend(desc)),
        /** @param {number} number @param {any} desc */
        depth: (number, desc)=>drawing.make(OBJECT.DEPTH, number, ...STRUCTURES.depth(desc)),
        /** @param {number} number @param {any} desc */
        raster: (number, desc)=>drawing.make(OBJECT.RASTER, number, ...STRUCTURES.raster(desc)),
        /** @param {number} number @param {any} desc */
        sampler: (number, desc)=>drawing.make(OBJECT.SAMPLER, number,
            ...STRUCTURES.sampler(desc)),
        /** @param {number} number @param {number} offset @param {Uint8Array} bytes */
        update: (number, offset, bytes)=>drawing.update(number, offset, bytes),
        /** @param {Uint32Array} records */
        play: records=>drawing.play(records),
        async frame(){
            await drawing.finish(0);
            return drawn();
        },
        drawing,
    });
}

/**
 * A record of the ring: the call, its arguments and what is copied after them.
 *
 * @param {string} name @param {...number} words
 */
export const record = (name, ...words)=>[D3D10_COMMANDS.commandSlot(name), (words.length + 2) * 4,
    ...words.map(word=>word >>> 0)];
