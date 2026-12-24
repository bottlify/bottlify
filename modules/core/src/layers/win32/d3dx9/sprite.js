/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { writeRecords } from '../../../system/records.js';
import { createComObject } from '../ole32/objects.js';
import { DEVICE, STATEBLOCK_APPLY, TEXTURE, UNKNOWN_RELEASE, createDeviceCalls } from './device.js';

/**
 * ID3DXSprite: textured rectangles queued between Begin and End and drawn on
 * the program's device, with the states D3DX documents for it -- its state
 * saved in a state block and put back at End unless the program says not to,
 * alpha blending when asked, the texture modulated by the sprite's colour.
 *
 * A sprite is placed in screen space: the rectangle of the texture it shows,
 * moved so its centre is at the position, through the 2D part of the sprite
 * transform. The object-space and billboard modes are told as divergences and
 * drawn in screen space.
 */

const IID_ID3DXSPRITE = '{BA0B762D-7D28-43EC-B9DC-2F84443B0614}';

const D3D_OK = 0;
const D3DERR_INVALIDCALL = 0x8876086c;
const E_OUTOFMEMORY = 0x8007000e;

/** D3DXSPRITE flags. */
export const SPRITE = Object.freeze({
    DONOTSAVESTATE: 0x1, DONOTMODIFY_RENDERSTATE: 0x2, OBJECTSPACE: 0x4, BILLBOARD: 0x8,
    ALPHABLEND: 0x10,
});

/** XYZRHW | DIFFUSE | TEX1: x, y, z, rhw, colour, u, v. */
const FVF = 0x144;
const STRIDE = 28;
const D3DPT_TRIANGLELIST = 4;

/** The render, stage and sampler states a sprite draws under, as [state, value]. */
const RENDER_STATES = [[7, 0], [14, 0], [15, 1], [24, 0], [25, 5], [22, 1], [137, 0],
    [28, 0], [29, 0], [52, 0], [8, 3], [168, 0xf], [19, 5], [20, 6]];
const STAGE_STATES = [[0, 1, 4], [0, 2, 2], [0, 3, 0], [0, 4, 4], [0, 5, 2], [0, 6, 0],
    [0, 11, 0], [0, 24, 0], [1, 1, 1], [1, 4, 1]];
const SAMPLER_STATES = [[5, 2], [6, 2], [7, 2], [1, 3], [2, 3]];

/**
 * @typedef {Object} SpriteHost
 * @property {import('../common/guest.js').Guest} guest  the guest's memory at the process's width
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {{ allocate: (bytes: number) => number, free: (address: number) => any }} [heap]
 * @property {(call: { entry: number, args: number[], thread?: any }) => Promise<number>}
 *     [callGuest]
 * @property {() => any} [currentThread]
 * @property {{ publish: (object: any, interfaceId: string) => number }} [vtables]
 */

/**
 * @typedef {Object} Queued
 * @property {number} texture
 * @property {number[] | null} source   left, top, right, bottom; null for the whole texture.
 * @property {number[]} center
 * @property {number[]} position
 * @property {number} color
 * @property {number[]} transform  The sprite transform when it was drawn.
 */

/**
 * @param {SpriteHost} host
 */
export function createSprites(host){
    const { method } = createDeviceCalls(host);
    const { guest } = host;
    /** @param {number} at @param {number} count */
    const floats = (at, count)=>guest.f32s(at, count, new Array(count));
    const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

    /**
     * Everything queued drawn, one DrawPrimitiveUP for each run of one texture.
     *
     * @param {any} state @param {any} thread
     * @returns {Promise<number>}
     */
    const flush = async(state, thread)=>{
        const queue = /** @type {Queued[]} */ (state.queue);
        state.queue = [];
        if (queue.length === 0)
        {
            return D3D_OK;
        }
        const device = state.device;
        const heap = /** @type {NonNullable<SpriteHost['heap']>} */ (host.heap);
        /** @param {number} object @param {number} slot @param {number[]} rest */
        const call = (object, slot, rest)=>method(thread, object, slot, rest);
        if (!(state.flags & SPRITE.DONOTMODIFY_RENDERSTATE))
        {
            await call(device, DEVICE.SetVertexShader, [0]);
            await call(device, DEVICE.SetPixelShader, [0]);
            for (const [name, value] of RENDER_STATES)
            {
                await call(device, DEVICE.SetRenderState, [name, value]);
            }
            await call(device, DEVICE.SetRenderState,
                [27, state.flags & SPRITE.ALPHABLEND ? 1 : 0]);
            for (const [stage, name, value] of STAGE_STATES)
            {
                await call(device, DEVICE.SetTextureStageState, [stage, name, value]);
            }
            for (const [name, value] of SAMPLER_STATES)
            {
                await call(device, DEVICE.SetSamplerState, [0, name, value]);
            }
        }
        await call(device, DEVICE.SetFVF, [FVF]);
        const desc = heap.allocate(32);
        if (desc === 0)
        {
            return E_OUTOFMEMORY;
        }
        /** @type {Map<number, number[]>} */
        const sizes = new Map();
        try
        {
            for (let first = 0; first < queue.length;)
            {
                const texture = queue[first].texture;
                let end = first;
                while (end < queue.length && queue[end].texture === texture)
                {
                    end++;
                }
                if (!sizes.has(texture))
                {
                    await call(texture, TEXTURE.GetLevelDesc, [0, desc]);
                    sizes.set(texture, [guest.u32(desc + 24), guest.u32(desc + 28)]);
                }
                const [width, height] = /** @type {number[]} */ (sizes.get(texture));
                const quad = 6 * STRIDE;
                const size = (end - first) * quad;
                const data = heap.allocate(size);
                if (data === 0)
                {
                    return E_OUTOFMEMORY;
                }
                try
                {
                    writeRecords(guest, data, size, (bytes, offset)=>{
                        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
                        for (let at = 0; at < bytes.length; at += quad)
                        {
                            const index = first + (offset + at) / quad;
                            writeQuad(view, at, queue[index], width, height);
                        }
                    }, quad);
                    await call(device, DEVICE.SetTexture, [0, texture]);
                    await call(device, DEVICE.DrawPrimitiveUP,
                        [D3DPT_TRIANGLELIST, (end - first) * 2, data, STRIDE]);
                }
                finally
                {
                    heap.free(data);
                }
                first = end;
            }
        }
        finally
        {
            heap.free(desc);
        }
        return D3D_OK;
    };

    /**
     * Begin's work once its handler has returned: the device's state kept in a
     * state block, unless the flags say not to.
     *
     * @param {any} state @param {number} flags @param {any} thread
     * @returns {Promise<number>}
     */
    const start = async(state, flags, thread)=>{
        state.begun = true;
        state.flags = flags >>> 0;
        if (state.flags & (SPRITE.OBJECTSPACE | SPRITE.BILLBOARD))
        {
            host.divergence?.('ID3DXSprite::Begin',
                'object space and billboards are drawn in screen space');
        }
        if (state.flags & SPRITE.DONOTSAVESTATE)
        {
            return D3D_OK;
        }
        await null;
        const heap = /** @type {NonNullable<SpriteHost['heap']>} */ (host.heap);
        const out = heap.allocate(guest.pointerSize);
        if (!out)
        {
            state.begun = false;
            return E_OUTOFMEMORY;
        }
        try
        {
            guest.setPtr(out, 0);
            const answer = await method(thread, state.device, DEVICE.CreateStateBlock, [1, out]);
            state.saved = answer === D3D_OK ? guest.ptr(out) : 0;
        }
        catch (e){
            state.begun = false;
            throw e;
        }
        finally
        {
            heap.free(out);
        }
        return D3D_OK;
    };

    /**
     * End's work: what is queued drawn, and the device's state put back.
     *
     * @param {any} state @param {any} thread
     * @returns {Promise<number>}
     */
    const finish = async(state, thread)=>{
        await null;
        state.begun = false;
        const saved = state.saved;
        state.saved = 0;
        try
        {
            return await flush(state, thread);
        }
        finally
        {
            if (saved)
            {
                try
                {
                    await method(thread, saved, STATEBLOCK_APPLY, []);
                }
                finally
                {
                    await method(thread, saved, UNKNOWN_RELEASE, []);
                }
            }
        }
    };

    /** Sprites by the interface pointer a program holds. @type {Map<number, any>} */
    const byPointer = new Map();

    /** @type {import('../ole32/objects.js').ComInterfaceDescriptor} */
    const sprite = {
        id: IID_ID3DXSPRITE,
        methods: [
            { sig: 'HRESULT GetDevice(LPDIRECT3DDEVICE9 *ppDevice)',
                name: 'GetDevice', invoke: (object, [out])=>{
                    if ((out >>> 0) === 0)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    guest.setPtr(out, object.state.device);
                    // A reference the caller releases.
                    const thread = host.currentThread?.();
                    return Promise.resolve().then(()=>method(thread, object.state.device, 1, []))
                        .then(()=>D3D_OK);
                } },
            { sig: 'HRESULT GetTransform(D3DXMATRIX *pTransform)',
                name: 'GetTransform', invoke: (object, [out])=>{
                    if ((out >>> 0) === 0)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    writeRecords(guest, out, 64, bytes=>{
                        const view = new DataView(bytes.buffer, bytes.byteOffset, 64);
                        for (let i = 0; i < 16; i++)
                        {
                            view.setFloat32(i * 4, object.state.transform[i], true);
                        }
                    }, 64);
                    return D3D_OK;
                } },
            { sig: 'HRESULT SetTransform(CONST D3DXMATRIX *pTransform)',
                name: 'SetTransform', invoke: (object, [at])=>{
                    if ((at >>> 0) === 0)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    object.state.transform = floats(at, 16);
                    return D3D_OK;
                } },
            { sig: 'HRESULT SetWorldViewRH(CONST D3DXMATRIX *pWorld, CONST D3DXMATRIX *pView)',
                name: 'SetWorldViewRH', invoke: ()=>D3D_OK },
            { sig: 'HRESULT SetWorldViewLH(CONST D3DXMATRIX *pWorld, CONST D3DXMATRIX *pView)',
                name: 'SetWorldViewLH', invoke: ()=>D3D_OK },
            { sig: 'HRESULT Begin(DWORD Flags)',
                name: 'Begin', invoke: (object, [flags])=>{
                    if (object.state.begun)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    return start(object.state, flags, host.currentThread?.());
                } },
            { sig: 'HRESULT Draw(LPDIRECT3DTEXTURE9 pTexture, CONST RECT *pSrcRect, '
                  + 'CONST D3DXVECTOR3 *pCenter, CONST D3DXVECTOR3 *pPosition, D3DCOLOR Color)',
            name: 'Draw', invoke: (object, args)=>{
                const [texture, source, center, position, color] = args;
                const state = object.state;
                if (!state.begun || (texture >>> 0) === 0)
                {
                    return D3DERR_INVALIDCALL;
                }
                const rect = (source >>> 0) === 0 ? null
                    : [0, 1, 2, 3].map(i=>guest.u32(source + i * 4) | 0);
                state.queue.push({ texture: texture >>> 0, source: rect,
                    center: (center >>> 0) === 0 ? [0, 0, 0] : floats(center, 3),
                    position: (position >>> 0) === 0 ? [0, 0, 0] : floats(position, 3),
                    color: color >>> 0, transform: state.transform });
                return D3D_OK;
            } },
            { sig: 'HRESULT Flush()',
                name: 'Flush', invoke: object=>{
                    if (!object.state.begun)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    const thread = host.currentThread?.();
                    return Promise.resolve().then(()=>flush(object.state, thread));
                } },
            { sig: 'HRESULT End()',
                name: 'End', invoke: object=>{
                    if (!object.state.begun)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    return finish(object.state, host.currentThread?.());
                } },
            { sig: 'HRESULT OnLostDevice()', name: 'OnLostDevice', invoke: ()=>D3D_OK },
            { sig: 'HRESULT OnResetDevice()', name: 'OnResetDevice', invoke: ()=>D3D_OK },
        ],
    };

    /**
     * A sprite object on `device`, its interface pointer for the program.
     *
     * @param {number} device
     * @returns {{ pointer: number, object: any }}
     */
    const create = device=>{
        const vtables = /** @type {NonNullable<SpriteHost['vtables']>} */ (host.vtables);
        const object = createComObject(IID_ID3DXSPRITE, { interfaces: [sprite],
            state: { device: device >>> 0, transform: IDENTITY.slice(), queue: [], begun: false,
                flags: 0, saved: 0 } });
        const pointer = vtables.publish(object, IID_ID3DXSPRITE);
        byPointer.set(pointer, object);
        return { pointer, object };
    };

    /**
     * A sprite of its own for whoever draws without one: begun, filled, ended.
     *
     * @param {number} device
     */
    const detached = device=>({ device: device >>> 0, transform: IDENTITY.slice(), queue: [],
        begun: false, flags: 0, saved: 0 });

    return { create, start, finish, detached, sprite,
        /** @param {number} pointer */
        stateAt: pointer=>byPointer.get(pointer >>> 0)?.state ?? null };
}

/**
 * Two triangles for one sprite, its texels on the pixels they cover: the
 * corners pulled back half a pixel, as a pre-transformed vertex is placed.
 *
 * @param {DataView} view @param {number} at @param {Queued} one
 * @param {number} width @param {number} height  The texture's.
 */
function writeQuad(view, at, one, width, height){
    const left = one.source?.[0] ?? 0;
    const top = one.source?.[1] ?? 0;
    const w = (one.source?.[2] ?? width) - left;
    const h = (one.source?.[3] ?? height) - top;
    const m = one.transform;
    for (let k = 0; k < 6; k++)
    {
        const x = k === 1 || k === 3 || k === 4 ? w : 0;
        const y = k === 2 || k >= 4 ? h : 0;
        const sx = x - one.center[0] + one.position[0];
        const sy = y - one.center[1] + one.position[1];
        const o = at + k * STRIDE;
        view.setFloat32(o, sx * m[0] + sy * m[4] + m[12] - 0.5, true);
        view.setFloat32(o + 4, sx * m[1] + sy * m[5] + m[13] - 0.5, true);
        view.setFloat32(o + 8, one.position[2], true);
        view.setFloat32(o + 12, 1, true);
        view.setUint32(o + 16, one.color, true);
        view.setFloat32(o + 20, (left + x) / width, true);
        view.setFloat32(o + 24, (top + y) / height, true);
    }
}
