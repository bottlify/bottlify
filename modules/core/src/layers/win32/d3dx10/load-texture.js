/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * D3DX10LoadTextureFromTexture and D3DX 11's: elements and levels of one texture put into
 * another's, a box of each, at another size or format by the filter, and the levels the source
 * has none for made from the last one put.
 *
 * All of it goes through the device the textures are of, as D3DX does: a level of the same size
 * and format is the device's own copy; any other is copied where the processor can read it, made
 * again, and copied in from a texture of its own. One level at a time, so that a texture loaded
 * into itself reads what the level before wrote (Wine's d3dx10 test).
 */

import { DIMENSION, dxgiLayout } from './dds10.js';
import { D3DX10_DEFAULT, levelAs, levelBelow, sameTexels } from './load.js';
import { FILTER, validFilter } from '../d3dx9/resample.js';
import { isBlockFormat } from './texels.js';
import { struct } from '../../../system/layout.js';

const S_OK = 0;
const E_FAIL = 0x80004005 | 0;
const E_OUTOFMEMORY = 0x8007000e | 0;
const D3DERR_INVALIDCALL = 0x8876086c | 0;

const UNKNOWN_RELEASE = 2;
/** ID3D10Resource's and ID3D11Resource's, the same there. */
const GET_DEVICE = 3;
const GET_TYPE = 7;
const USAGE = Object.freeze({ DEFAULT: 0, IMMUTABLE: 1, STAGING: 3 });
const BIND_SHADER_RESOURCE = 8;
const CPU_ACCESS_READ = 0x20000;
const MAP_READ = 1;

/** D3DX10_TEXTURE_LOAD_INFO. */
const TEXTURE_LOAD_INFO = struct([['pSrcBox', 'ptr'], ['pDstBox', 'ptr'], ['SrcFirstMip', 'u32'],
    ['DstFirstMip', 'u32'], ['NumMips', 'u32'], ['SrcFirstElement', 'u32'],
    ['DstFirstElement', 'u32'], ['NumElements', 'u32'], ['Filter', 'u32'], ['MipFilter', 'u32']]);
/** D3D10_MAPPED_TEXTURE3D, which begins as the 2D one does, and D3D11_MAPPED_SUBRESOURCE. */
const MAPPED = struct([['pData', 'ptr'], ['RowPitch', 'u32'], ['DepthPitch', 'u32']]);
/** The largest description, then a D3D10_BOX and a mapping: what the calls are asked with. */
const DESC_BYTES = 0x30;
const BOX_BYTES = 24;

/**
 * Half open: left, top, front, right, bottom, back, as D3D10_BOX lies.
 * @typedef {[number, number, number, number, number, number]} Box
 *
 * @typedef {{ at: number, dimension: number, size: [number, number, number], mips: number,
 *     elements: number, format: number, samples: number, usage: number }} Texture
 */

/** @typedef {import('./load.js').Plan<Uint8Array>} Plan */
/** @typedef {ReturnType<typeof import('../d3dx9/device.js').createDeviceCalls>} DeviceCalls */

/**
 * The calls a texture's bytes go through, which Direct3D 10 has on the device and on the texture
 * and Direct3D 11 on the context. `at`: the device's or the context's pointer.
 *
 * @typedef {{ getDesc: number, copy: (at: number) => [number, number],
 *     map: (at: number, resource: number, index: number) => [number, number, number[]],
 *     unmap: (at: number, resource: number, index: number) => [number, number, number[]] }}
 *     ResourceCalls
 */

/**
 * @param {import('../d3dx9/device.js').DeviceHost & { currentThread?: () => any,
 *     divergence?: (api: string, detail: string) => void }} host
 * @param {{ method: DeviceCalls['method'], calls: ResourceCalls,
 *     create: (device: number, plan: Plan, out: number, thread: any) => Promise<number> }} library
 */
export function createTextureLoad(host, { method, calls, create }){
    const { guest } = host;

    /** @param {any} thread @param {number} at @param {number} room @returns {Promise<Texture>} */
    const described = async(thread, at, room)=>{
        await method(thread, at, GET_TYPE, [room]);
        const dimension = guest.u32(room);
        await method(thread, at, calls.getDesc, [room]);
        const words = Array.from({ length: 11 }, (_, i)=>guest.u32(room + i * 4));
        if (dimension === DIMENSION.TEXTURE3D)
        {
            const [width, height, depth, mips, format, usage] = words;
            return { at, dimension, size: [width, height, depth], mips, elements: 1, format,
                samples: 1, usage };
        }
        if (dimension === DIMENSION.TEXTURE1D)
        {
            const [width, mips, elements, format, usage] = words;
            return { at, dimension, size: [width, 1, 1], mips, elements, format, samples: 1,
                usage };
        }
        const [width, height, mips, elements, format, samples, , usage] = words;
        return { at, dimension, size: [width, height, 1], mips, elements, format, samples, usage };
    };

    /** @param {[number, number, number]} size @param {number} level */
    const sizeAt = (size, level)=>/** @type {[number, number, number]} */ (
        size.map(n=>Math.max(1, n >> level)));

    /**
     * The program's box of the first level loaded, or that whole level; null for one that is none.
     * An empty one is of a texel.
     *
     * @param {number} at @param {Texture} texture @param {number} level
     * @returns {Box | null}
     */
    const boxAt = (at, texture, level)=>{
        const size = sizeAt(texture.size, level);
        if (at === 0)
        {
            return [0, 0, 0, ...size];
        }
        const box = Array.from({ length: 6 }, (_, i)=>guest.u32(at + i * 4));
        for (let axis = 0; axis < 3; axis++)
        {
            if (box[axis] > box[axis + 3] || box[axis + 3] > size[axis])
            {
                return null;
            }
            box[axis + 3] = Math.max(box[axis + 3], box[axis] + 1);
        }
        return /** @type {Box} */ (box);
    };

    /** A box `down` levels on. @param {Box} box @param {number} down @returns {Box} */
    const boxBelow = (box, down)=>{
        const from = box.slice(0, 3).map(n=>n >> down);
        return /** @type {Box} */ ([...from, ...from.map((n, axis)=>
            Math.max(n + 1, box[axis + 3] >> down))]);
    };

    /** @param {Box} box @returns {[number, number, number]} */
    const extent = box=>[box[3] - box[0], box[4] - box[1], box[5] - box[2]];

    /**
     * A texture of one level to go between: made from `data`, or for the processor to read.
     *
     * @param {number} dimension @param {number} format @param {[number, number, number]} size
     * @param {Uint8Array | null} data
     * @returns {Plan}
     */
    const between = (dimension, format, [width, height, depth], data)=>{
        const { rowBytes, rows } = /** @type {NonNullable<ReturnType<typeof dxgiLayout>>} */ (
            dxgiLayout(format, width, height));
        // A device makes blocks by whole ones.
        const whole = (/** @type {number} */ n)=>(isBlockFormat(format) ? Math.ceil(n / 4) * 4 : n);
        return { dimension, width: whole(width), height: whole(height), depth, mips: 1,
            arraySize: 1, format, misc: 0, usage: data ? USAGE.DEFAULT : USAGE.STAGING,
            bind: data ? BIND_SHADER_RESOURCE : 0, cpu: data ? 0 : CPU_ACCESS_READ,
            subresources: data ? [{ data, length: data.length, pitch: rowBytes,
                slice: rowBytes * rows }] : [] };
    };

    /**
     * One load's calls, on its device and thread, with room for what they are asked with.
     *
     * @param {any} thread @param {number} device @param {number} context @param {number} room
     */
    const onDevice = (thread, device, context, room)=>{
        const boxRoom = room + DESC_BYTES;
        const mapped = boxRoom + BOX_BYTES;
        const M = MAPPED.at(guest.pointerSize);
        const [copier, copySlot] = calls.copy(context);

        /**
         * @param {number} to @param {number} index @param {Box} place @param {number} from
         * @param {number} fromIndex @param {Box} box
         */
        const copy = (to, index, place, from, fromIndex, box)=>{
            guest.set32s(boxRoom, box);
            return method(thread, copier, copySlot, [to, index, ...place.slice(0, 3), from,
                fromIndex, boxRoom]);
        };

        /**
         * A texture to go between made, used and let go of.
         * @template T
         * @param {Plan} plan @param {(at: number) => Promise<T>} use
         * @returns {Promise<T | number>}
         */
        const through = async(plan, use)=>{
            const made = await create(device, plan, room, thread);
            if (made !== S_OK)
            {
                return made;
            }
            const at = guest.ptr(room);
            try
            {
                return await use(at);
            }
            finally
            {
                await method(thread, at, UNKNOWN_RELEASE, []);
            }
        };

        /**
         * A level's box as bytes, its rows together.
         *
         * @param {Texture} texture @param {number} index @param {Box} box
         * @returns {Promise<Uint8Array | number>}
         */
        const read = (texture, index, box)=>{
            const [width, height, depth] = extent(box);
            const { format } = texture;
            const { rowBytes, rows } = /** @type {NonNullable<ReturnType<typeof dxgiLayout>>} */ (
                dxgiLayout(format, width, height));
            return through(between(texture.dimension, format, [width, height, depth], null),
                async staging=>{
                    await copy(staging, 0, [0, 0, 0, 0, 0, 0], texture.at, index, box);
                    const [mapper, slot, args] = calls.map(context, staging, 0);
                    const answer = await method(thread, mapper, slot, [...args, MAP_READ, 0,
                        mapped]) | 0;
                    if (answer < 0)
                    {
                        return answer;
                    }
                    const bytes = new Uint8Array(rowBytes * rows * depth);
                    const [data, pitch] = [guest.ptr(mapped + M.pData),
                        guest.u32(mapped + M.RowPitch)];
                    const slice = depth > 1 ? guest.u32(mapped + M.DepthPitch) : 0;
                    for (let row = 0; row < rows * depth; row++)
                    {
                        guest.snapshot(data + Math.floor(row / rows) * slice + row % rows * pitch,
                            rowBytes, bytes.subarray(row * rowBytes, (row + 1) * rowBytes));
                    }
                    const [unmapper, unmapSlot, rest] = calls.unmap(context, staging, 0);
                    await method(thread, unmapper, unmapSlot, rest);
                    return bytes;
                });
        };

        /**
         * @param {Texture} texture @param {number} index @param {Box} box @param {Uint8Array} data
         */
        const write = (texture, index, box, data)=>{
            const size = extent(box);
            return through(between(texture.dimension, texture.format, size, data), async made=>{
                const whole = isBlockFormat(texture.format) ? size.map((n, axis)=>(axis < 2
                    ? Math.ceil(n / 4) * 4 : n)) : size;
                await copy(texture.at, index, box, made, 0, [0, 0, 0, whole[0], whole[1],
                    whole[2]]);
                return S_OK;
            });
        };

        return { copy, read, write };
    };

    /**
     * What a load's two textures and information come to: what each level is made of, or an answer.
     *
     * @param {Texture} source @param {Texture} target @param {number} at  The information, or 0.
     */
    const planned = (source, target, at)=>{
        const L = TEXTURE_LOAD_INFO.at(guest.pointerSize);
        /** Every field is 0 or the default where there is no information. @param {number} offset */
        const field = offset=>(at === 0 ? 0 : guest.u32(at + offset));
        const all = (/** @type {number} */ n)=>(n === 0 || n === D3DX10_DEFAULT ? Infinity : n);
        const filterOf = (/** @type {number} */ n)=>(n === 0 || n === D3DX10_DEFAULT
            ? FILTER.LINEAR : n);
        const [fromMip, toMip] = [field(L.SrcFirstMip), field(L.DstFirstMip)];
        const [from, to] = [field(L.SrcFirstElement), field(L.DstFirstElement)];
        const elements = Math.min(all(field(L.NumElements)), source.elements - from,
            target.elements - to);
        const levels = Math.min(all(field(L.NumMips)), target.mips - toMip);
        const filter = filterOf(field(L.Filter));
        const mipFilter = filterOf(field(L.MipFilter));
        const sourceBox = boxAt(at === 0 ? 0 : guest.ptr(at + L.pSrcBox), source, fromMip);
        const targetBox = boxAt(at === 0 ? 0 : guest.ptr(at + L.pDstBox), target, toMip);
        if (target.usage === USAGE.IMMUTABLE || source.samples > 1 || target.samples > 1
            || !sourceBox || !targetBox)
        {
            return D3DERR_INVALIDCALL;
        }
        // Nothing to load is a load done, whatever the filters are.
        if (elements <= 0 || levels <= 0)
        {
            return S_OK;
        }
        const loaded = Math.min(levels, source.mips - fromMip);
        if (!validFilter(filter) || (loaded < levels && !validFilter(mipFilter))
            || (source.at === target.at && from === to && fromMip === toMip))
        {
            return D3DERR_INVALIDCALL;
        }
        return loaded <= 0 ? S_OK : { from, to, fromMip, toMip, elements, levels, loaded, filter,
            mipFilter, sourceBox, targetBox };
    };

    /**
     * @param {string} api @param {number} context  The context's pointer, or 0 where the device
     *     has the calls.
     * @param {number} sourceAt @param {number} infoAt @param {number} targetAt
     */
    const loadTexture = async(api, context, sourceAt, infoAt, targetAt)=>{
        if (sourceAt === 0 || targetAt === 0 || !host.callGuest || !host.heap)
        {
            return D3DERR_INVALIDCALL;
        }
        const thread = host.currentThread?.();
        await null;
        const { heap } = host;
        const room = heap.allocate(DESC_BYTES + BOX_BYTES + MAPPED.at(guest.pointerSize).SIZE);
        if (room === 0)
        {
            return E_OUTOFMEMORY;
        }
        let device = 0;
        try
        {
            const source = await described(thread, sourceAt, room);
            const target = await described(thread, targetAt, room);
            const plan = planned(source, target, infoAt);
            if (typeof plan === 'number')
            {
                return plan;
            }
            if (!dxgiLayout(source.format, 1, 1) || !dxgiLayout(target.format, 1, 1))
            {
                host.divergence?.(api, `answered E_FAIL: format ${source.format} or`
                    + ` ${target.format} is not laid out here`);
                return E_FAIL;
            }
            await method(thread, targetAt, GET_DEVICE, [room]);
            device = guest.ptr(room);
            const { copy, read, write } = onDevice(thread, device, context || device, room);
            const same = sameTexels(source.format, target.format, plan.filter);
            for (let element = 0; element < plan.elements; element++)
            {
                /** What was put into the level above, where it came through the processor. */
                let above = /** @type {Uint8Array | null} */ (null);
                for (let down = 0; down < plan.levels; down++)
                {
                    const index = (plan.to + element) * target.mips + plan.toMip + down;
                    const box = boxBelow(plan.targetBox, down);
                    const size = extent(box);
                    const made = down < plan.loaded;
                    const fromBox = boxBelow(made ? plan.sourceBox : plan.targetBox,
                        made ? down : down - 1);
                    const fromSize = extent(fromBox);
                    const fromIndex = made
                        ? (plan.from + element) * source.mips + plan.fromMip + down : index - 1;
                    if (made && same && fromSize.every((n, axis)=>n === size[axis]))
                    {
                        await copy(target.at, index, box, source.at, fromIndex, fromBox);
                        above = null;
                        continue;
                    }
                    const input = made ? await read(source, fromIndex, fromBox)
                        : above ?? await read(target, fromIndex, fromBox);
                    if (typeof input === 'number')
                    {
                        return input;
                    }
                    const [width, height, depth] = fromSize;
                    const level = { width, height, depth, data: input };
                    const bytes = made ? levelAs(guest.run, level, source.format, ...size,
                        target.format, plan.filter)
                        : levelBelow(guest.run, level, target.format, ...size, plan.mipFilter);
                    if (!bytes)
                    {
                        host.divergence?.(api, `answered E_FAIL: format ${source.format} is not`
                            + ` made format ${target.format} or another size here`);
                        return E_FAIL;
                    }
                    const written = await write(target, index, box, bytes);
                    if (written !== S_OK)
                    {
                        return written;
                    }
                    above = bytes;
                }
            }
            return S_OK;
        }
        finally
        {
            if (device !== 0)
            {
                await method(thread, device, UNKNOWN_RELEASE, []);
            }
            heap.free(room);
        }
    };

    return loadTexture;
}
