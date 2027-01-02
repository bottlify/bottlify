/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { CUBE_FACES } from './cube-faces.js';
import { LOCKED_RECT_BYTES, RTYPE, SURFACE_DESC_BYTES, TEXTURE, createDeviceCalls }
    from './device.js';
import { FMT, isSupported, layoutOf } from './formats.js';
import { D3DXFloat32To16Array } from './inguest-vector.js';
import { textureWork, writeRows } from './texture-work.js';
import { texelsOf } from '../images-rust/texels.js';
import { partsOf } from '../../../system/signature.js';

/**
 * D3DXFillTexture, D3DXFillCubeTexture, D3DXFillVolumeTexture and their TX forms: every texel
 * of every level asked of the program's own function, or of a texture shader, at the texel's
 * centre, and written in the level's format - the formats the loaders write, through eight
 * bits a channel, and the floating-point ones from the floats as they are.
 *
 * A texel of a cube map is the point of the cube it stands for, its sides at -1 and 1, and the
 * size it is given is 0 along the face's axis.
 */

const D3D_OK = 0;
const D3DERR_INVALIDCALL = 0x8876086c;
const E_OUTOFMEMORY = 0x8007000e;

/** The floating-point formats a fill writes: bytes a channel, and how many channels. */
const FLOATS = new Map([[111, [2, 1]], [112, [2, 2]], [113, [2, 4]], [114, [4, 1]],
    [115, [4, 2]], [116, [4, 4]]]);

/**
 * A slice's texels packed one by one, each before the next is painted over it in the guest.
 *
 * @param {import('../common/guest.js').Guest} guest @param {number} color
 * @param {number} format @param {number} width @param {number} height
 * @param {import('./texture-work.js').Work} work
 */
function fillPlane(guest, color, format, width, height, work){
    const rgba = new Float32Array(4);
    /** The same, as the callback's words: a float is given to a texel as it is. */
    const words = new Int32Array(rgba.buffer);
    const floats = FLOATS.get(format);
    if (floats)
    {
        const [bytes, channels] = floats;
        const out = work.allocate(width * height * bytes * channels);
        const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
        const pixels = {
            u32: (/** @type {number} */ at)=>words[at / 4] >>> 0,
            setU16: (/** @type {number} */ at, /** @type {number} */ value)=>
                view.setUint16(at, value, true),
        };
        /** @param {number} index */
        const put = index=>{
            guest.i32s(color, 4, words);
            const at = index * channels * bytes;
            if (bytes === 2)
            {
                D3DXFloat32To16Array(/** @type {any} */ (pixels), at, 0, channels);
                return;
            }
            for (let c = 0; c < channels; c++)
            {
                view.setInt32(at + c * bytes, words[c], true);
            }
        };
        return { put, packed: ()=>out };
    }
    const bgra = work.allocate(width * height * 4);
    const { rowBytes, rows } = layoutOf(format, width, height);
    const encoded = format === FMT.A8R8G8B8 ? null : work.allocate(rowBytes * rows);
    /** @param {number} v */
    const unorm = v=>Math.round(Math.min(1, Math.max(0, v)) * 255);
    /** @param {number} index */
    const put = index=>{
        guest.i32s(color, 4, words);
        const at = index * 4;
        bgra[at] = unorm(rgba[2]);
        bgra[at + 1] = unorm(rgba[1]);
        bgra[at + 2] = unorm(rgba[0]);
        bgra[at + 3] = unorm(rgba[3]);
    };
    return { put, packed: ()=>encoded
        ? texelsOf(guest.run).encode(format, bgra, width, height, encoded) : bgra };
}

/**
 * Where a texel's centre is, and its size, each of three numbers; a 2D texture's third is 0.
 *
 * @typedef {{ at: (face: number, x: number, y: number, z: number) => number[],
 *     size: (face: number) => number[] }} Places
 */

/**
 * @param {number} type  D3DRESOURCETYPE. @param {number} width @param {number} height
 * @param {number} depth @returns {Places}
 */
function placesOf(type, width, height, depth){
    if (type === RTYPE.CUBETEXTURE)
    {
        return { at: (face, x, y)=>CUBE_FACES[face]((2 * x + 1) / width - 1,
            (2 * y + 1) / width - 1),
        size: face=>[0, 1, 2].map(axis=>(axis === face >> 1 ? 0 : 2 / width)) };
    }
    const isVolume = type === RTYPE.VOLUMETEXTURE;
    return { at: (_, x, y, z)=>[(x + 0.5) / width, (y + 0.5) / height,
        isVolume ? (z + 0.5) / depth : 0],
    size: ()=>[1 / width, 1 / height, isVolume ? 1 / depth : 0] };
}

/**
 * The colour of a texel, into the guest at `out`: from its place at `at` and its size at `size`.
 *
 * @typedef {(out: number, at: number, size: number) => void | Promise<unknown>} Painter
 */

/**
 * @param {import('./texture-tools.js').TextureToolsHost} host
 * @param {(shader: number) => Painter | null} painterOf  A texture shader's, by its pointer.
 */
export function createTextureFills(host, painterOf){
    const { lockedBox, lockedRect, method } = createDeviceCalls(host);
    const { guest } = host;

    /**
     * @param {string} api @param {number} texture @param {number} type
     * @param {Painter} paint @param {any} thread
     * @param {import('./texture-work.js').Work} work
     * @returns {Promise<number>}
     */
    const fill = async(api, texture, type, paint, thread, work)=>{
        await null;
        const heap = /** @type {NonNullable<import('./device.js').DeviceHost['heap']>} */ (
            host.heap);
        const isVolume = type === RTYPE.VOLUMETEXTURE;
        // The level's description, its lock, then the colour, the texel's place and its size.
        const scratch = heap.allocate(SURFACE_DESC_BYTES + LOCKED_RECT_BYTES + 16 + 2 * 12);
        if (scratch === 0)
        {
            return E_OUTOFMEMORY;
        }
        const locked = scratch + SURFACE_DESC_BYTES;
        const out = locked + LOCKED_RECT_BYTES;
        const [placeAt, sizeAt] = [out + 16, out + 28];
        /** @param {number} to @param {number[]} numbers */
        const put = (to, numbers)=>numbers.forEach((value, i)=>guest.setF32(to + i * 4, value));
        /**
         * @param {number} format @param {number} width @param {number} height
         * @param {number} depth @param {Places} places @param {number} face
         */
        const slices = async(format, width, height, depth, places, face)=>{
            const { pitch, slicePitch, bits } = isVolume ? lockedBox(locked)
                : { ...lockedRect(locked), slicePitch: 0 };
            const plane = fillPlane(guest, out, format, width, height, work);
            const rows = FLOATS.has(format) ? height : layoutOf(format, width, height).rows;
            put(sizeAt, places.size(face));
            for (let z = 0; z < depth; z++)
            {
                for (let i = 0; i < width * height; i++)
                {
                    guest.fill(out, 0, 16);
                    put(placeAt, places.at(face, i % width, Math.floor(i / width), z));
                    const painted = paint(out, placeAt, sizeAt);
                    if (painted)
                    {
                        await painted;
                    }
                    plane.put(i);
                }
                writeRows(guest, bits + z * slicePitch, pitch, rows, plane.packed());
            }
        };
        try
        {
            const levels = await method(thread, texture, TEXTURE.GetLevelCount, []);
            for (let level = 0; level < levels; level++)
            {
                const described = await method(thread, texture, TEXTURE.GetLevelDesc,
                    [level, scratch]);
                if (described !== D3D_OK)
                {
                    return described;
                }
                const format = guest.u32(scratch);
                const [width, height, depth = 1] = (isVolume ? [16, 20, 24] : [24, 28]).map(at=>
                    guest.u32(scratch + at));
                if (!FLOATS.has(format) && !isSupported(format))
                {
                    host.divergence?.(api, `format ${format} is not one a fill writes: answered `
                        + 'D3DERR_INVALIDCALL');
                    return D3DERR_INVALIDCALL;
                }
                const places = placesOf(type, width, height, depth);
                for (let face = 0; face < (type === RTYPE.CUBETEXTURE ? 6 : 1); face++)
                {
                    const which = type === RTYPE.CUBETEXTURE ? [face, level] : [level];
                    const answer = await method(thread, texture, TEXTURE.LockRect,
                        [...which, locked, 0, 0]);
                    if (answer !== D3D_OK)
                    {
                        return answer;
                    }
                    try
                    {
                        await slices(format, width, height, depth, places, face);
                    }
                    finally
                    {
                        await method(thread, texture, TEXTURE.UnlockRect, which);
                        work.rewind(-1);
                    }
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
     * @param {string} sig @param {number} type
     * @param {(args: number[], thread: any) => Painter | null} painter  Null for none to ask.
     */
    const entry = (sig, type, painter)=>({ sig,
        handler: (/** @type {number[]} */ [texture, ...rest])=>{
            const thread = host.currentThread?.();
            const paint = texture !== 0 && host.callGuest && host.heap ? painter(rest, thread)
                : null;
            return paint ? textureWork(guest, work=>fill(partsOf(sig).name, texture, type, paint,
                thread, work)) : D3DERR_INVALIDCALL;
        } });

    /** @type {Record<string, { sig: string, handler: (args: number[]) => any }>} */
    const exports = {};
    for (const [name, pointer, type, asked] of /** @type {const} */ ([
        ['D3DXFillTexture', 'LPDIRECT3DTEXTURE9', RTYPE.TEXTURE, 'LPD3DXFILL2D'],
        ['D3DXFillCubeTexture', 'LPDIRECT3DCUBETEXTURE9', RTYPE.CUBETEXTURE, 'LPD3DXFILL3D'],
        ['D3DXFillVolumeTexture', 'LPDIRECT3DVOLUMETEXTURE9', RTYPE.VOLUMETEXTURE,
            'LPD3DXFILL3D']]))
    {
        // VOID WINAPI (D3DXVECTOR4 *pOut, const *pTexCoord, const *pTexelSize, LPVOID pData).
        exports[name] = entry(`HRESULT ${name}(${pointer} pTexture, ${asked} pFunction, `
            + 'LPVOID pData)', type, ([code, data], thread)=>(code === 0 ? null
            : (out, at, size)=>/** @type {NonNullable<typeof host.callGuest>} */ (host.callGuest)({
                entry: code, args: [out, at, size, data],
                ...(thread === undefined ? {} : { thread }) })));
        exports[`${name}TX`] = entry(`HRESULT ${name}TX(${pointer} pTexture, `
            + 'LPD3DXTEXTURESHADER pTextureShader)', type, ([shader])=>painterOf(shader));
    }
    return exports;
}
