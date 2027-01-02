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
import { testScratch } from '../../cache/testing.fixture.js';
import { deviceRooms } from '../device-rooms.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { D3D10_COMMANDS } from '../d3d10/commands.js';
import {
    D3D10_CPU_ACCESS, D3D10_DRIVER_TYPE, D3D10_MAP, D3D10_QUERY, D3D10_SDK_VERSION,
    D3D10_SRV_DIMENSION, D3D10_USAGE, D3D_FEATURE_LEVEL, FORMAT_INFO, S_OK,
} from '../d3d10/constants.js';
import { D3D10CreateDevice, D3D11CreateDevice } from '../d3d10/device.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { shownOf, watchDraws } from './drawn.fixture.js';
import { BINDS, HOLDS_COUNTS, OBJECT, SAID, STAGE, createDrawing } from './drawing.mjs';
import { testSpanSets } from '../../../system/byte-spans.fixture.js';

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
 * What a view is of, by its number, and what it says, in Direct3D's words; none is all of it.
 *
 * @typedef {{ of: number, desc: any, whole: any }} ViewSpec  `whole`: the texture's description
 * @typedef {ViewSpec & { depth: boolean }} TargetSpec
 * @typedef {{ entries: import('../d3d10/streamout.js').StreamOutputEntry[], drawn: number,
 *     strides: number[] | null }} Streamed  what a geometry shader streams out
 * @typedef {{ of: number, desc: any, bytes?: number }} WrittenSpec  a
 *     D3D11_UNORDERED_ACCESS_VIEW_DESC, and the bytes of a buffer's element
 * @typedef {{ bytes: Uint8Array, pitch: number, slice?: number }} Image  rows of a subresource, a
 *     pitch apart, and a volume's slices
 * @typedef {{ left: number, top: number, front: number, right: number, bottom: number,
 *     back: number }} Box
 * @typedef {{ of: number, format: number, first: number, count: number, bytes: number,
 *     raw?: boolean }}
 *     BufferViewSpec  a buffer's number, and the bytes of an element
 * @typedef {ReturnType<typeof inJavaScript>} Side
 */

/** D3D_DRIVER_TYPE_HARDWARE, as Direct3D 11 numbers it. */
const HARDWARE11 = 1;
/** D3D10_RESOURCE_MISC_TEXTURECUBE. */
const CUBE = 4;
/**
 * Where a subresource of a texture the program maps lies from the texture's first byte, its rows
 * one after another.
 *
 * @param {any} desc @param {number} subresource
 * @param {{ bytes: number, edge?: number }} of  a texel's bytes, or a block's
 */
export function placeOf(desc, subresource, { bytes, edge = 1 }){
    const lengths = Array.from({ length: desc.MipLevels }, (_, level)=>{
        const [width, height, depth] = [desc.Width, desc.Height, desc.Depth ?? 1].map(side=>
            Math.max(1, side >> level));
        return Math.ceil(width / edge) * bytes * Math.ceil(height / edge) * depth;
    });
    const level = subresource % desc.MipLevels;
    const layer = lengths.reduce((all, one)=>all + one, 0);
    return { at: (subresource - level) / desc.MipLevels * layer
        + lengths.slice(0, level).reduce((all, one)=>all + one, 0), length: lengths[level] };
}

/** A side's guest memory: a heap of pages, and a watch over the program's stores. */
function guestMemory(){
    const memory = new Uint8Array(1 << 20);
    const [FIRST, PAGE] = [0x10000, 0xfff];
    let next = FIRST;
    /** @type {Set<number>} */
    const written = new Set();
    /** Whether each page that is watched was lent to who reads it: one that was not may be on a
     * disk, and read as zeros. @type {Map<number, boolean>} */
    const lent = new Map();
    const port = /** @type {any} */ (portOver(memory));
    /** @param {number} address @param {number} bytes */
    const pagesOf = (address, bytes)=>{
        const first = address >>> 12;
        return Array.from({ length: bytes ? (address + bytes - 1 >>> 12) - first + 1 : 0 },
            (_, at)=>first + at);
    };
    /** @param {number} address @param {number} bytes @param {any[]} rest */
    const snapshot = (address, bytes, ...rest)=>{
        pagesOf(address, bytes).forEach(page=>assert.notEqual(lent.get(page), false,
            `page ${page} is read, and was not lent`));
        return port.snapshot(address, bytes, ...rest);
    };
    return {
        /** The program's store. @param {number} address @param {Uint8Array} bytes */
        store(address, bytes){
            memory.set(bytes, address);
            for (let page = address >>> 12; page <= address + bytes.length - 1 >>> 12; page++)
            {
                written.add(page);
            }
        },
        /** @param {number} address @param {number} length */
        held: (address, length)=>memory.slice(address, address + length),
        storage: {
            allocate: (/** @type {number} */ bytes)=>{
                const at = next;
                next += bytes + PAGE & ~PAGE;
                return at;
            },
            free: ()=>{},
            memory: { ...port, snapshot },
            watchWrites: (/** @type {number} */ from, /** @type {number} */ bytes)=>{
                pagesOf(from, bytes).forEach(page=>lent.set(page, true));
                let first = true;
                return {
                    sets: testSpanSets,
                    take: (/** @type {number} */ address, /** @type {number} */ length)=>{
                        const all = pagesOf(address, length);
                        const pages = all.filter(page=>written.delete(page));
                        // At the first look all of it is.
                        first || all.forEach(page=>lent.set(page, pages.includes(page)));
                        first = false;
                        return pages;
                    },
                };
            },
        },
    };
}

/** @param {Parameters<typeof createFakeDevice>[0]} options */
function watched(options){
    const gpu = createFakeDevice(options);
    /** @type {Map<any, string>} */
    const names = new Map();
    return { gpu, drawn: watchDraws(gpu, texture=>names.get(texture)),
        /** The texture made since a call, known by a name. @param {number} from
         * @param {string} name */
        named: (from, name)=>{
            const call = gpu.calls.slice(from).find(({ op })=>op === 'createTexture');
            names.set(call.texture, name);
        } };
}

/** @param {{ features: string[], unclips: boolean, samples?: number, blocks?: boolean,
 *     eleven?: boolean, live?: any }} can
 *     `samples`: what the GPU answers for every draw counted */
export function inJavaScript(can){
    const { gpu, named, drawn } = watched({ features: can.features,
        occlusionSamples: ()=>can.samples ?? 0 });
    /** @type {string[]} */
    const said = [];
    /** What was last shown. */
    let shown = '';
    const backend = createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
        presentTo: ({ surface })=>{
            shown = shownOf(surface.texture);
        }, now: ()=>0 });
    const { store, held: bytesAt, storage: guest } = guestMemory();
    /** @type {any} */
    const out = {};
    const options = { ...deviceRooms(), backend, guest, depthClipControl: can.unclips,
        live: can.live, gpuDevice: gpu.device,
        compressedTextures: can.blocks !== false,
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }),
        divergence: (/** @type {string} */ _, /** @type {string} */ detail)=>
            void said.push(detail) };
    out.wantDevice = out.wantContext = true;
    assert.equal(can.eleven ? D3D11CreateDevice(null, HARDWARE11, null, 0,
        [D3D_FEATURE_LEVEL.LEVEL_11_0], out, options) : D3D10CreateDevice(null,
        D3D10_DRIVER_TYPE.HARDWARE, null, 0, D3D10_SDK_VERSION, out, options), S_OK);
    const { device } = out;
    /** @type {any[]} */
    const objects = [];
    /** @param {number} number @param {string} method @param {any[]} args */
    const made = (number, method, ...args)=>{
        const held = /** @type {any} */ ({});
        assert.equal(device[method](...args, held), S_OK, method);
        objects[number] = held.resource ?? held.view ?? held.shader ?? held.layout ?? held.state;
        return objects[number];
    };
    return {
        gpu, said, drawn, store, device, context: out.context,
        /**
         * A buffer the program maps: its storages, which both sides have at the same addresses, the
         * second told of them.
         *
         * @type {(number: number, length: number, bind: number, places?: readonly number[]) =>
         *     readonly number[]}
         */
        mapped: (number, ByteWidth, BindFlags)=>{
            const buffer = made(number, 'CreateBuffer', { ByteWidth, Usage: D3D10_USAGE.DYNAMIC,
                BindFlags, CPUAccessFlags: D3D10_CPU_ACCESS.WRITE, MiscFlags: 0 }, null);
            return [buffer.base, buffer.AddStorages(1, Math.ceil(ByteWidth / 16) * 16)];
        },
        /**
         * A resource the program maps and nothing draws with, or one it writes and a shader reads
         * where it has a name; and where its bytes lie, which the second side is told.
         *
         * @type {(number: number, desc: any, name?: string, place?: number) => number}
         */
        placed(number, desc, name){
            const from = gpu.calls.length;
            const { DYNAMIC, STAGING } = D3D10_USAGE;
            const { READ, WRITE } = D3D10_CPU_ACCESS;
            const method = desc.ByteWidth ? 'CreateBuffer' : desc.Depth ? 'CreateTexture3D'
                : 'CreateTexture2D';
            const resource = made(number, method, { ...desc, MiscFlags: 0,
                ...name ? { Usage: DYNAMIC, CPUAccessFlags: WRITE }
                    : { Usage: STAGING, CPUAccessFlags: READ | WRITE, BindFlags: 0 } }, null);
            name && named(from, name);
            const held = /** @type {any} */ ({});
            assert.equal(resource.Map(0, name ? D3D10_MAP.WRITE_DISCARD : D3D10_MAP.READ, 0, held),
                S_OK);
            resource.Unmap(0);
            return held.pData;
        },
        /** What a map of a subresource finds, once it is there. @param {number} number
         * @param {number} subresource @param {number} address @param {number} length */
        async found(number, subresource, address, length){
            const held = /** @type {any} */ ({});
            assert.equal(await objects[number].Map(subresource, D3D10_MAP.READ, 0, held), S_OK);
            assert.deepEqual([held.pData, held.bytes], [address, length]);
            objects[number].Unmap(subresource);
            return bytesAt(address, length);
        },
        /** A map of one only mapped, a store so far into the subresource at a place, and the
         * unmap. @param {number} number @param {number} subresource @param {number} address
         * @param {number} from @param {Uint8Array} bytes */
        async written(number, subresource, address, from, bytes){
            const held = /** @type {any} */ ({});
            assert.equal(await objects[number].Map(subresource, D3D10_MAP.WRITE, 0, held), S_OK);
            assert.equal(held.pData, address);
            store(address + from, bytes);
            objects[number].Unmap(subresource);
        },
        /** The same of a texture a shader reads. @param {number} number @param {number} address
         * @param {number} from @param {Uint8Array} bytes */
        rewritten(number, address, from, bytes){
            const held = /** @type {any} */ ({});
            assert.equal(objects[number].Map(0, D3D10_MAP.WRITE_DISCARD, 0, held), S_OK);
            assert.equal(held.pData, address);
            store(address + from, bytes);
            objects[number].Unmap(0);
        },
        /** @param {number} number @param {BufferViewSpec} spec */
        bufferView: (number, { of, format, first, count, raw })=>made(number,
            'CreateShaderResourceView', objects[of], raw ? { Format: format, FirstElement: first,
                // D3D11_SRV_DIMENSION_BUFFEREX, and its flag of bytes.
                ViewDimension: 11, NumElements: count, Flags: 1 } : { Format: format,
                ElementOffset: first, ViewDimension: D3D10_SRV_DIMENSION.BUFFER,
                ElementWidth: count }),
        /** @param {number} number @param {string} name @param {any} desc
         * @param {Image[] | null} [images]  each subresource's first bytes */
        texture(number, name, desc, images = null){
            const from = gpu.calls.length;
            made(number, desc.Depth ? 'CreateTexture3D' : 'CreateTexture2D', desc,
                images?.map(({ bytes, pitch, slice })=>({ pSysMem: bytes, SysMemPitch: pitch,
                    SysMemSlicePitch: slice })) ?? null);
            named(from, name);
        },
        /** @param {number} number @param {ViewSpec} spec */
        view: (number, { of, desc })=>made(number, 'CreateShaderResourceView', objects[of], desc),
        /** @param {number} number @param {TargetSpec} spec */
        target: (number, { of, depth, desc })=>made(number, depth ? 'CreateDepthStencilView'
            : 'CreateRenderTargetView', objects[of], desc),
        /** @param {number} number @param {Uint8Array} bytes @param {number} bind
         * @param {{ MiscFlags11: number, StructureByteStride: number }} [eleven]  what Direct3D 11
         *     says of one read by bytes or by structures */
        buffer: (number, bytes, bind, eleven)=>made(number, 'CreateBuffer', { ByteWidth:
            bytes.length, Usage: 0, BindFlags: bind, CPUAccessFlags: 0, MiscFlags: 0, ...eleven },
        { pSysMem: bytes }),
        /** @param {number} number @param {Uint8Array} bytes @param {Streamed} [streamed] */
        geometry: (number, bytes, streamed)=>(streamed
            ? made(number, 'CreateGeometryShaderWithStreamOutput', bytes, streamed.entries,
                streamed.strides, streamed.drawn) : made(number, 'CreateGeometryShader', bytes)),
        /** @param {readonly number[]} buffers @param {readonly number[]} offsets */
        streamTo: (buffers, offsets)=>(out.context ?? device).SOSetTargets(buffers.map(number=>
            objects[number] ?? null), offsets),
        drawAuto: ()=>(out.context ?? device).DrawAuto(),
        /** @param {number} number @param {Uint8Array} bytes */
        computeShader: (number, bytes)=>made(number, 'CreateComputeShader', bytes),
        hullShader: (/** @type {number} */ number, /** @type {Uint8Array} */ bytes)=>
            made(number, 'CreateHullShader', bytes),
        domainShader: (/** @type {number} */ number, /** @type {Uint8Array} */ bytes)=>
            made(number, 'CreateDomainShader', bytes),
        /** What a shader writes through: a buffer's elements, or a texture's level.
         * @param {number} number @param {WrittenSpec} spec */
        writtenView: (number, { of, desc })=>made(number, 'CreateUnorderedAccessView', objects[of],
            desc),
        /** @param {'CS' | 'HS' | 'DS'} stage
         * @param {'Shader' | 'ConstantBuffers' | 'ShaderResources' | 'Samplers'} what
         * @param {number} start @param {readonly number[]} numbers */
        setStage(stage, what, start, numbers){
            const all = numbers.map(number=>objects[number] ?? null);
            what === 'Shader' ? out.context[`${stage}SetShader`](all[0])
                : out.context[`${stage}Set${what}`](start, all);
        },
        /** @param {number} start @param {readonly number[]} views @param {readonly number[]} counts */
        setWritten: (start, views, counts)=>out.context.CSSetUnorderedAccessViews(start,
            views.map(number=>objects[number] ?? null), counts),
        /** What a pixel shader writes through, the targets as they are. @param {number} start
         * @param {readonly number[]} views @param {readonly number[]} counts */
        setDrawnWritten: (start, views, counts)=>
            out.context.OMSetRenderTargetsAndUnorderedAccessViews(0xffffffff, [], null, start,
                views.length, views.map(number=>objects[number] ?? null), counts),
        /** @param {number} x @param {number} y @param {number} z */
        dispatch: (x, y, z)=>out.context.Dispatch(x, y, z),
        /** Counts a buffer has. @param {number} of @param {number} at */
        dispatchIndirect: (of, at)=>out.context.DispatchIndirect(objects[of], at),
        /** @param {boolean} indexed @param {number} of @param {number} at */
        drawIndirect: (indexed, of, at)=>(indexed
            ? out.context.DrawIndexedInstancedIndirect(objects[of], at)
            : out.context.DrawInstancedIndirect(objects[of], at)),
        /** @param {number} view @param {readonly number[]} values @param {boolean} float */
        clearWritten: (view, values, float)=>out.context[`ClearUnorderedAccessView${float ? 'Float'
            : 'Uint'}`](objects[view], values),
        /** @param {number} to @param {number} offset @param {number} view */
        copyCount: (to, offset, view)=>out.context.CopyStructureCount(objects[to], offset,
            objects[view]),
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
        /** @param {number} to @param {number} into @param {readonly number[]} at
         * @param {number} from @param {number} of @param {Box | null} box */
        copy(to, into, at, from, of, box){
            device.CopySubresourceRegion(objects[to], into, ...at, objects[from], of, box);
        },
        /** @param {number} to @param {number} from */
        copyAll(to, from){
            device.CopyResource(objects[to], objects[from]);
        },
        /** @param {number} view */
        mips(view){
            device.GenerateMips(objects[view]);
        },
        /** @param {number} to @param {number} into @param {number} from @param {number} of
         * @param {number} format */
        resolve(to, into, from, of, format){
            device.ResolveSubresource(objects[to], into, objects[from], of, format);
        },
        /** A query of the samples that pass. @param {number} number */
        query(number){
            const held = /** @type {any} */ ({});
            assert.equal(device.CreateQuery({ Query: D3D10_QUERY.OCCLUSION, MiscFlags: 0 }, held),
                S_OK);
            objects[number] = held.query;
        },
        /** @param {number} number */
        begin: number=>objects[number].Begin(),
        /** @param {number} number */
        end: number=>objects[number].End(),
        /** What one that ended counted. @param {number} number @returns {number | null} */
        counted(number){
            const held = /** @type {any} */ ({});
            return objects[number].GetData(true, 8, 0, held) === S_OK
                ? Number(new DataView(held.data.buffer, held.data.byteOffset).getBigUint64(0, true))
                : null;
        },
        /** A part of a buffer written. @param {number} number @param {number} offset
         * @param {Uint8Array} bytes */
        update(number, offset, bytes){
            device.UpdateSubresource(objects[number], 0, { left: offset, top: 0, front: 0,
                right: offset + bytes.length, bottom: 1, back: 1 }, bytes, 0, 0);
        },
        /** @param {number} number @param {number} subresource @param {Box | null} box
         * @param {Image} image */
        updateTexture(number, subresource, box, { bytes, pitch, slice = 0 }){
            device.UpdateSubresource(objects[number], subresource, box, bytes, pitch, slice);
        },
        /** @param {Uint32Array} records */
        play(records){
            const bytes = new Uint8Array(records.buffer, records.byteOffset, records.byteLength);
            D3D10_COMMANDS.runCommands(device, bytes, D3D10_COMMANDS.commandObjects(bytes,
                number=>(number && objects[number]) || null), name=>assert.fail(`${name} refused`));
        },
        /** A back buffer presented: what is shown, and what was drawn. @param {number} number */
        async present(number){
            await device.present(objects[number]);
            await device.idle();
            return { shown, drawn: drawn() };
        },
        /** What was called so far to the GPU, not waited for. */
        flush: ()=>device.Flush(),
        /** The frame handed to the GPU, and what it drew. */
        async frame(){
            device.Flush();
            await device.idle();
            return drawn();
        },
    };
}

/** @param {{ features: string[], unclips: boolean, floors?: boolean, delay?: number,
 *     samples?: number, eleven?: boolean, keeps?: boolean }} can
 * @returns {Side & { drawing: ReturnType<typeof createDrawing> }} */
export function inRust(can){
    const { gpu, named, drawn } = watched({ features: can.features,
        pipelineDelayMs: can.delay, occlusionSamples: ()=>can.samples ?? 0 });
    /** @type {string[]} */
    const said = [];
    const device = Object.assign(gpu.device, { queue: gpu.queue,
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }) });
    const say = (/** @type {string} */ detail, /** @type {number} */ what)=>{
        if (what === SAID.LACKS)
        {
            // A program of a gate asks for nothing the core has not.
            throw new Error(`the core has not: ${detail}`);
        }
        said.push(what === SAID.LOST ? `lost: ${detail}` : detail);
    };
    const { store, held, storage: guest } = guestMemory();
    let shown = '';
    const show = (/** @type {any} */ texture)=>{
        shown = shownOf(texture);
    };
    const drawing = createDrawing(MODULE, device, { say, guest, show, unclips: can.unclips,
        floors: can.floors ?? can.eleven,
        keeps: can.keeps });
    return /** @type {any} */ ({
        gpu, said, drawn, store,
        /** @param {number} number @param {number} length @param {number} bind
         * @param {readonly number[]} [places] */
        mapped(number, length, bind, places = []){
            drawing.make(OBJECT.BUFFER, number, length, D3D10_USAGE.DYNAMIC, bind);
            places.forEach(place=>drawing.watch(place, length));
            return places;
        },
        /** @param {number} number @param {any} desc @param {string} [name]
         * @param {number} [place] */
        placed(number, desc, name, place = 0){
            const from = gpu.calls.length;
            // D3D10_RESOURCE_DIMENSION_BUFFER, TEXTURE2D or 3D.
            const sides = desc.ByteWidth ? [1, desc.ByteWidth, 1, 1, 1, 1, 0]
                : [desc.Depth ? 4 : 3, desc.Width, desc.Height, desc.Depth ?? 1, desc.MipLevels,
                    desc.ArraySize ?? 1, desc.Format];
            if (name)
            {
                drawing.make(OBJECT.TEXTURE, number, ...sides, 1, desc.BindFlags);
                const { bytesPerPixel: bytes, blockEdge: edge } = FORMAT_INFO[desc.Format];
                drawing.watch(place, placeOf(desc, 0, { bytes, edge }).length);
                named(from, name);
            }
            else
            {
                drawing.make(OBJECT.STAGED, number, ...sides, place, 0);
            }
            return place;
        },
        /** @param {number} number @param {number} _ @param {number} address
         * @param {number} length */
        async found(number, _, address, length){
            await drawing.landed(number);
            return held(address, length);
        },
        /** @param {number} number @param {number} _ @param {number} address
         * @param {number} from @param {Uint8Array} bytes */
        async written(number, _, address, from, bytes){
            await drawing.landed(number);
            store(address + from, bytes);
        },
        /** @param {number} number @param {number} address @param {number} from
         * @param {Uint8Array} bytes */
        rewritten(number, address, from, bytes){
            store(address + from, bytes);
            drawing.unmapTexture(number, 0, address);
        },
        /** @param {number} number @param {BufferViewSpec} spec */
        bufferView: (number, { of, format, first, count, bytes })=>
            drawing.make(OBJECT.BUFFER_VIEW, number, of, format, first, count, bytes),
        /** @param {number} number @param {string} name @param {any} desc
         * @param {Image[] | null} [images] */
        texture(number, name, desc, images = null){
            const from = gpu.calls.length;
            // D3D10_RESOURCE_DIMENSION_TEXTURE3D or 2D.
            drawing.make(OBJECT.TEXTURE, number, desc.Depth ? 4 : 3, desc.Width, desc.Height,
                desc.Depth ?? 1, desc.MipLevels, desc.ArraySize ?? 1, desc.Format,
                desc.SampleDesc?.Count ?? 1, desc.BindFlags);
            images?.forEach(({ bytes, pitch, slice = 0 }, at)=>
                drawing.updateTexture(number, at, null, bytes, pitch, slice));
            named(from, name);
        },
        /** @param {number} number @param {ViewSpec} spec */
        view(number, { of, desc, whole }){
            const SHAPE = D3D10_SRV_DIMENSION;
            const { Format, ViewDimension, MostDetailedMip = 0, MipLevels = -1,
                FirstArraySlice = 0, ArraySize = -1 } = desc ?? { Format: whole.Format,
                ViewDimension: whole.MiscFlags & CUBE ? SHAPE.TEXTURECUBE
                    : whole.Depth ? SHAPE.TEXTURE3D : whole.ArraySize > 1 ? SHAPE.TEXTURE2DARRAY
                        : SHAPE.TEXTURE2D };
            drawing.make(OBJECT.TEXTURE_VIEW, number, of, Format, ViewDimension, MostDetailedMip,
                MipLevels >>> 0, FirstArraySlice, ArraySize >>> 0);
        },
        /** @param {number} number @param {TargetSpec} spec */
        target(number, { of, desc, whole }){
            const { Format, MipSlice = 0, Flags = 0 } = desc ?? whole;
            const first = desc?.FirstArraySlice ?? desc?.FirstWSlice ?? 0;
            const count = desc ? desc.ArraySize ?? desc.WSize ?? 1 : whole.Depth ?? whole.ArraySize;
            drawing.make(OBJECT.TEXTURE_TARGET, number, of, Format, MipSlice, first, count, Flags);
        },
        /** @param {number} number @param {Uint8Array} bytes @param {number} bind
         * @param {any} [eleven]  what Direct3D 11 says of it besides */
        buffer(number, bytes, bind, eleven){
            drawing.make(OBJECT.BUFFER, number, bytes.length, 0, bind
                | ((eleven?.MiscFlags11 ?? 0) & 0x10 ? HOLDS_COUNTS : 0));
            drawing.update(number, 0, bytes);
        },
        /** @param {number} number @param {Uint8Array} bytes */
        shader: (number, bytes)=>drawing.make(OBJECT.SHADER, number, bytes),
        /** @param {number} number @param {Uint8Array} bytes @param {Streamed} [out] */
        geometry(number, bytes, out){
            drawing.make(OBJECT.SHADER, number, bytes);
            out && drawing.streamsOut(number, out.drawn, ...[0, 1, 2, 3].map(at=>
                out.strides?.[at] ?? 0), out.entries.length, ...out.entries.flatMap(one=>[
                utf8.encode(one.SemanticName ?? ''), one.Stream, one.SemanticIndex,
                one.StartComponent, one.ComponentCount, one.OutputSlot]));
        },
        /** @param {readonly number[]} buffers @param {readonly number[]} offsets */
        streamTo: (buffers, offsets)=>drawing.streamTo(buffers, offsets),
        drawAuto: ()=>drawing.drawAuto(),
        /** @param {number} number @param {Uint8Array} bytes */
        computeShader: (number, bytes)=>drawing.make(OBJECT.SHADER, number, bytes),
        hullShader: (/** @type {number} */ number, /** @type {Uint8Array} */ bytes)=>
            drawing.make(OBJECT.SHADER, number, bytes),
        domainShader: (/** @type {number} */ number, /** @type {Uint8Array} */ bytes)=>
            drawing.make(OBJECT.SHADER, number, bytes),
        /** @param {number} number @param {WrittenSpec} spec */
        writtenView(number, { of, desc, bytes = 0 }){
            desc.ViewDimension === 1 ? drawing.make(OBJECT.WRITTEN, number, of, 0, desc.Format,
                desc.FirstElement, desc.NumElements, bytes)
                : drawing.make(OBJECT.WRITTEN, number, of, 1, desc.Format, desc.MipSlice ?? 0,
                    desc.FirstArraySlice ?? 0, desc.ArraySize ?? 1);
        },
        /** @param {'CS' | 'HS' | 'DS'} stage
         * @param {'Shader' | 'ConstantBuffers' | 'ShaderResources' | 'Samplers'} what
         * @param {number} start @param {readonly number[]} numbers */
        setStage: (stage, what, start, numbers)=>drawing.setStage({ CS: STAGE.COMPUTE,
            HS: STAGE.HULL, DS: STAGE.DOMAIN }[stage], { Shader: BINDS.SHADER,
            ConstantBuffers: BINDS.CONSTANTS, ShaderResources: BINDS.VIEWS,
            Samplers: BINDS.SAMPLERS }[what], start, numbers),
        /** @param {number} start @param {readonly number[]} views @param {readonly number[]} counts */
        setWritten: (start, views, counts)=>drawing.setWritten(3, start, views, counts),
        /** @param {number} start @param {readonly number[]} views @param {readonly number[]} counts */
        setDrawnWritten: (start, views, counts)=>drawing.setWritten(1, start, views, counts),
        /** @param {number} x @param {number} y @param {number} z */
        dispatch: (x, y, z)=>drawing.dispatch(x, y, z),
        /** @param {number} of @param {number} at */
        dispatchIndirect: (of, at)=>drawing.dispatchIndirect(of, at),
        /** @param {boolean} indexed @param {number} of @param {number} at */
        drawIndirect: (indexed, of, at)=>drawing.drawIndirect(indexed, of, at),
        /** @param {number} view @param {readonly number[]} values @param {boolean} float */
        clearWritten: (view, values, float)=>drawing.clearWritten(view, values, float),
        /** @param {number} to @param {number} offset @param {number} view */
        copyCount: (to, offset, view)=>drawing.copyCount(to, offset, view),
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
        /** @param {number} number @param {number} subresource @param {Box | null} box
         * @param {Image} image */
        updateTexture: (number, subresource, box, { bytes, pitch, slice = 0 })=>
            drawing.updateTexture(number, subresource, box, bytes, pitch, slice),
        /** @param {number} to @param {number} into @param {readonly number[]} at
         * @param {number} from @param {number} of @param {Box | null} box */
        copy: (to, into, at, from, of, box)=>drawing.copy(to, into, at, from, of, box),
        /** @param {number} to @param {number} from */
        copyAll: (to, from)=>drawing.copyAll(to, from),
        /** @param {number} view */
        mips: view=>drawing.mips(view),
        /** @param {number} to @param {number} into @param {number} from @param {number} of
         * @param {number} format */
        resolve: (to, into, from, of, format)=>drawing.resolve(to, into, from, of, format),
        query: ()=>{},
        /** @param {number} number */
        begin: number=>drawing.countFrom(number),
        /** @param {number} number */
        end: number=>drawing.countTo(number),
        /** @param {number} number */
        counted: number=>drawing.counted(number),
        /** @param {Uint32Array} records */
        play: records=>drawing.play(records),
        /** @param {number} number */
        async present(number){
            await drawing.present(number);
            return { shown, drawn: drawn() };
        },
        flush(){
            drawing.finish();
        },
        async frame(){
            await drawing.finish();
            // What was counted comes in a task of its own.
            await new Promise(resolve=>setTimeout(resolve));
            await new Promise(resolve=>setImmediate(resolve));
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
