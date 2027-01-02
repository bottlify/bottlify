/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * D3DXFilterTexture: every level below one made of the level above it, in a flat, a cube or a
 * volume texture - through their locks, or by the device where they are render targets.
 */

import { convertLevel, isReadable, isWritable } from './convert-level.js';
import { DEVICE, LOCKED_RECT_BYTES, POINTER_BYTES, RTYPE, SURFACE_DESC_BYTES, TEXTURE,
    UNKNOWN_RELEASE, createDeviceCalls } from './device.js';
import { D3DX_DEFAULT } from './image-levels.js';
import { FILTER, validFilter } from './resample.js';
import { readPlace, textureWork, writePlace } from './texture-work.js';

const D3D_OK = 0;
const D3DERR_INVALIDCALL = 0x8876086c;
const E_NOTIMPL = 0x80004001;
const E_OUTOFMEMORY = 0x8007000e;
const D3DLOCK_READONLY = 0x10;
const D3DUSAGE_RENDERTARGET = 0x1;
const D3DTEXF_POINT = 1;
const D3DTEXF_LINEAR = 2;

/** @typedef {import('../common/image-work.js').Work} Work */
/** @typedef {{ format: number, width: number, height: number, depth: number }} Shape */

/**
 * The filter asked for, its default by the size of the first level; null for one there is not.
 *
 * @param {number} asked @param {Shape} shape
 */
function filterFor(asked, { width, height, depth }){
    return asked >>> 0 !== D3DX_DEFAULT ? asked
        : [width, height, depth].every(side=>(side & side - 1) === 0) ? FILTER.BOX
            : FILTER.TRIANGLE | FILTER.DITHER;
}

/**
 * @param {import('./texture-tools.js').TextureToolsHost} host
 * @param {import('./surface-scene.js').LoadSurface} loadSurface  D3DXLoadSurfaceFromSurface.
 */
export function createFilterTexture(host, loadSurface){
    const { lockedBox, lockedRect, method } = createDeviceCalls(host);
    const { guest } = host;
    const api = 'D3DXFilterTexture';

    /**
     * The levels of a render target's texture, which will not lock, each drawn by the
     * device from the one above: at a ratio of two its linear filter is the box.
     *
     * @param {any} thread @param {number} texture @param {number} type
     * @param {number} top @param {number} levels @param {boolean} picked
     * @returns {Promise<number>}
     */
    const stretched = async(thread, texture, type, top, levels, picked)=>{
        const heap = /** @type {NonNullable<import('./device.js').DeviceHost['heap']>} */ (host.heap);
        const out = heap.allocate(POINTER_BYTES);
        if (out === 0)
        {
            return E_OUTOFMEMORY;
        }
        /** What is held: the device, then the level above and the level below. */
        const held = [0, 0, 0];
        /** @param {number} slot @param {number[]} rest @param {number} into */
        const take = async(slot, rest, into)=>{
            guest.setPtr(out, 0);
            const answer = await method(thread, texture, slot, [...rest, out]);
            held[into] = guest.ptr(out);
            return answer;
        };
        const faces = type === RTYPE.CUBETEXTURE ? [0, 1, 2, 3, 4, 5].map(face=>[face]) : [[]];
        try
        {
            let answer = await take(TEXTURE.GetDevice, [], 0);
            for (const face of faces)
            {
                for (let level = top + 1; level < levels && answer === D3D_OK; level++)
                {
                    answer = await take(TEXTURE.GetSurfaceLevel, [...face, level - 1], 1)
                        || await take(TEXTURE.GetSurfaceLevel, [...face, level], 2)
                        || await scaled(thread, held, picked);
                    for (const into of [1, 2])
                    {
                        await letGo(thread, held, into);
                    }
                }
            }
            return answer;
        }
        finally
        {
            heap.free(out);
            await letGo(thread, held, 0);
        }
    };
    /**
     * One level drawn into the next on their device, or copied through system memory where
     * it will not: two levels of one texture are not stretched on every path.
     *
     * @param {any} thread @param {number[]} held @param {boolean} picked
     */
    const scaled = async(thread, [device, above, below], picked)=>(
        await method(thread, device, DEVICE.StretchRect, [above, 0, below, 0,
            picked ? D3DTEXF_POINT : D3DTEXF_LINEAR]) === D3D_OK ? D3D_OK
            : (await loadSurface([below, 0, 0, above, 0, 0,
                picked ? FILTER.POINT : FILTER.BOX, 0], thread)) >>> 0);

    /** @param {any} thread @param {number[]} held @param {number} at */
    const letGo = async(thread, held, at)=>{
        const object = held[at];
        held[at] = 0;
        if (object !== 0)
        {
            await method(thread, object, UNKNOWN_RELEASE, []);
        }
    };

    /**
     * @param {any} thread @param {number} texture @param {number} scratch @param {boolean} volume
     * @param {number} level
     */
    const shapeOf = async(thread, texture, scratch, volume, level)=>{
        const answer = await method(thread, texture, TEXTURE.GetLevelDesc, [level, scratch]);
        if (answer !== D3D_OK)
        {
            return answer;
        }
        const size = volume ? 16 : 24;
        return { format: guest.u32(scratch), width: guest.u32(scratch + size),
            height: guest.u32(scratch + size + 4), depth: volume ? guest.u32(scratch + 24) : 1,
            isDrawn: (guest.u32(scratch + 8) & D3DUSAGE_RENDERTARGET) !== 0 };
    };

    /**
     * @param {number} texture @param {number} source @param {number} asked @param {any} thread
     * @param {Work} work
     * @returns {Promise<number>}
     */
    const filtered = async(texture, source, asked, thread, work)=>{
        // Into the guest only once the handler has returned.
        await null;
        const type = await method(thread, texture, TEXTURE.GetType, []);
        if (type < RTYPE.TEXTURE || type > RTYPE.CUBETEXTURE)
        {
            return D3DERR_INVALIDCALL;
        }
        const volume = type === RTYPE.VOLUMETEXTURE;
        const levels = await method(thread, texture, TEXTURE.GetLevelCount, []);
        const top = source >>> 0 === D3DX_DEFAULT ? 0 : source;
        if (top >= levels)
        {
            return D3DERR_INVALIDCALL;
        }
        const heap = /** @type {NonNullable<import('./device.js').DeviceHost['heap']>} */ (
            host.heap);
        const scratch = heap.allocate(SURFACE_DESC_BYTES + LOCKED_RECT_BYTES);
        if (scratch === 0)
        {
            return E_OUTOFMEMORY;
        }
        const locked = scratch + SURFACE_DESC_BYTES;
        try
        {
            /** @type {Shape[]} */
            const shapes = [];
            let isDrawn = false;
            for (let level = top; level < levels; level++)
            {
                const shape = await shapeOf(thread, texture, scratch, volume, level);
                if (typeof shape === 'number')
                {
                    return shape;
                }
                isDrawn = shape.isDrawn;
                shapes[level] = shape;
            }
            const filter = filterFor(asked, shapes[top]);
            if (isDrawn)
            {
                return await stretched(thread, texture, type, top, levels,
                    (filter & 7) <= FILTER.POINT);
            }
            const { format } = shapes[top];
            if (!isReadable(format) || !isWritable(format))
            {
                host.divergence?.(api, `format ${format} is not one a filter writes: answered `
                    + 'E_NOTIMPL');
                return E_NOTIMPL;
            }
            for (const face of type === RTYPE.CUBETEXTURE ? [[0], [1], [2], [3], [4], [5]] : [[]])
            {
                // A cube texture's LockRect and UnlockRect name the face first.
                const answer = await faceFiltered(thread, texture, face, shapes, top, filter,
                    volume, locked, work);
                work.rewind(-1);
                if (answer !== D3D_OK)
                {
                    // The device keeps it where nothing of it is read or written by the program.
                    host.divergence?.(api, 'the texture will not lock'
                        + ` (0x${answer.toString(16)}): its levels are left as they are`);
                    return D3D_OK;
                }
            }
            return D3D_OK;
        }
        finally
        {
            heap.free(scratch);
        }
    };

    /**
     * @param {any} thread @param {number} texture @param {number[]} face @param {Shape[]} shapes
     * @param {number} top @param {number} filter @param {boolean} volume @param {number} locked
     * @param {Work} work
     */
    const faceFiltered = async(thread, texture, face, shapes, top, filter, volume, locked, work)=>{
        /** @type {Uint8Array | null} */
        let above = null;
        for (let level = top; level < shapes.length; level++)
        {
            const answer = await method(thread, texture, TEXTURE.LockRect, [...face, level, locked,
                0, level === top ? D3DLOCK_READONLY : 0]);
            if (answer !== D3D_OK)
            {
                return answer;
            }
            try
            {
                const shape = shapes[level];
                const place = volume ? lockedBox(locked)
                    : { ...lockedRect(locked), slicePitch: 0 };
                if (!above)
                {
                    above = readPlace(guest, place, shape, work, true);
                    continue;
                }
                above = convertLevel(work, above, shapes[level - 1], shape, { filter });
                writePlace(guest, place, shape, above);
            }
            finally
            {
                await method(thread, texture, TEXTURE.UnlockRect, [...face, level]);
            }
        }
        return D3D_OK;
    };

    /** @param {number[]} args @param {any} [thread]  whose call it answers, given past an await */
    const filterTexture = ([texture, , source, filter], thread = host.currentThread?.())=>
        (texture === 0 || !host.callGuest || !host.heap
            || (filter >>> 0 !== D3DX_DEFAULT && !validFilter(filter)) ? D3DERR_INVALIDCALL
            : textureWork(guest, work=>filtered(texture, source, filter, thread, work)));
    return {
        sig: 'HRESULT D3DXFilterTexture(LPDIRECT3DBASETEXTURE9 pBaseTexture, '
            + 'const PALETTEENTRY *pPalette, UINT SrcLevel, DWORD MipFilter)',
        /** @param {number[]} args */
        handler: args=>filterTexture(args),
        work: filterTexture,
    };
}
