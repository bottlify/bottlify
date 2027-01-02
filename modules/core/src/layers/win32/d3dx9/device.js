/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { stepsThroughPromises } from '../../../system/steps.js';

/**
 * Steps of a host call that calls the guest: each guest call yielded, what it
 * returned handed back (EAX, signed), the answer returned.
 *
 * @typedef {Generator<import('../../../system/steps.js').GuestCall, any, any>} Steps
 */

/**
 * D3DX's way to a program's device: the device's own methods, called through
 * the vtable its pointer leads to, as D3DX itself calls them. What a method
 * does is the graphics layer's; this layer sits below it and reaches it only
 * the way the program does.
 *
 * A call goes into the guest, so it is made from a handler that has already
 * returned its promise -- the bridge builds the frame below the host call in
 * flight, and a handler's call is in flight only once it has returned -- and
 * names the thread whose call it answers.
 */

/** IDirect3DDevice9's slots, after IUnknown's three, in d3d9.h's order. */
export const DEVICE = Object.freeze({
    GetDirect3D: 6, GetDeviceCaps: 7, GetDisplayMode: 8, GetCreationParameters: 9,
    CreateTexture: 23, CreateVolumeTexture: 24, CreateCubeTexture: 25,
    CreateVertexBuffer: 26,
    CreateIndexBuffer: 27, CreateRenderTarget: 28,
    CreateDepthStencilSurface: 29, UpdateSurface: 30, UpdateTexture: 31,
    GetRenderTargetData: 32, StretchRect: 34,
    CreateOffscreenPlainSurface: 36, SetRenderTarget: 37, GetRenderTarget: 38,
    SetDepthStencilSurface: 39, GetDepthStencilSurface: 40, BeginScene: 41, EndScene: 42,
    SetTransform: 44, SetViewport: 47, GetViewport: 48, SetRenderState: 57,
    CreateStateBlock: 59, SetTexture: 65, SetTextureStageState: 67, SetSamplerState: 69,
    DrawIndexedPrimitive: 82, DrawPrimitiveUP: 83, CreateVertexDeclaration: 86,
    SetVertexDeclaration: 87, SetFVF: 89, SetVertexShader: 92, SetStreamSource: 100,
    SetIndices: 104, SetPixelShader: 107,
});

/** IDirect3D9's CheckDeviceFormat. */
export const D3D9_CHECK_DEVICE_FORMAT = 10;

/** IUnknown's AddRef and Release, and IDirect3DStateBlock9's Apply. */
export const UNKNOWN_ADDREF = 1;
export const UNKNOWN_RELEASE = 2;
export const STATEBLOCK_APPLY = 5;

/** IDirect3DTexture9's slots. */
export const TEXTURE = Object.freeze({ GetDevice: 3, GetType: 10, GetLevelCount: 13,
    GetLevelDesc: 17, GetSurfaceLevel: 18, LockRect: 19, UnlockRect: 20 });

/** IDirect3DVolumeTexture9's slots where they differ in name: a box where a texture has a rect. */
export const VOLUME_TEXTURE = Object.freeze({ GetLevelCount: 13, GetLevelDesc: 17, LockBox: 19,
    UnlockBox: 20 });

/** IDirect3DVolume9's slots. */
export const VOLUME = Object.freeze({ GetDevice: 3, GetDesc: 8, LockBox: 9, UnlockBox: 10 });

/** IDirect3DIndexBuffer9's slots, which IDirect3DVertexBuffer9's are too. */
export const INDEX_BUFFER = Object.freeze({ Lock: 11, Unlock: 12 });
export const VERTEX_BUFFER = INDEX_BUFFER;

/** IDirect3DSurface9's slots. */
export const SURFACE = Object.freeze({ GetDevice: 3, GetDesc: 12, LockRect: 13, UnlockRect: 14 });

const E_OUTOFMEMORY = 0x8007000e;

/** D3DTRANSFORMSTATETYPE. */
const WORLD = 256;
const VIEW = 2;
const PROJECTION = 3;
const IDENTITY = Object.freeze([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

/**
 * @typedef {Object} DeviceHost
 * @property {import('../common/guest.js').Guest} guest  the guest's memory at the process's width
 * @property {{ allocate: (bytes: number) => number, free: (address: number) => any }} [heap]
 * @property {(call: { entry: number, args: number[], thread?: any }) => Promise<number>}
 *     [callGuest]
 * @property {(steps: any) => any} [drive]
 *           Steps that call the guest, run in the slice the call came in (`bridge.drive`).
 */

/**
 * Room for a D3DLOCKED_RECT at either width (INT Pitch; void *pBits: 8 bytes, 16 with
 * a quadword pointer) and for an out pointer.
 */
export const LOCKED_RECT_BYTES = 16;
export const POINTER_BYTES = 8;
/** D3DSURFACE_DESC, and D3DVOLUME_DESC, which is a word shorter. */
export const SURFACE_DESC_BYTES = 32;
/** D3DRESOURCETYPE of the textures. */
export const RTYPE = Object.freeze({ TEXTURE: 3, VOLUMETEXTURE: 4, CUBETEXTURE: 5 });

/**
 * @param {DeviceHost} host
 */
export function createDeviceCalls(host){
    const { guest } = host;
    /** A pointer's bytes in the calling process. */
    const pointer = guest.pointerSize;
    /**
     * A method of a COM object in guest memory, its answer as an unsigned HRESULT.
     *
     * @param {any} thread @param {number} object @param {number} slot
     * @param {(number | bigint)[]} rest  a quadword by value as the width passes it
     * @returns {Promise<number>}
     */
    const method = (thread, object, slot, rest)=>
        /** @type {NonNullable<DeviceHost['callGuest']>} */ (host.callGuest)({
            entry: guest.method(object, slot),
            args: /** @type {number[]} */ ([object, ...rest]),
            ...(thread === undefined ? {} : { thread }),
        }).then(answer=>answer >>> 0);
    /**
     * A D3DLOCKED_RECT read: the pointer follows the pitch at the pointer's own alignment.
     *
     * @param {number} at
     */
    const lockedRect = at=>({ pitch: guest.u32(at), bits: guest.ptr(at + pointer) });
    /** A D3DLOCKED_BOX read: the row's pitch, the slice's, then the pointer. @param {number} at */
    const lockedBox = at=>({ pitch: guest.u32(at), slicePitch: guest.u32(at + 4),
        bits: guest.ptr(at + 8) });
    /**
     * The same call as a step of work that makes many: `answerWith` runs them.
     *
     * @param {any} thread @param {number} object @param {number} slot @param {number[]} rest
     * @returns {Steps}
     */
    const methodStep = function*(thread, object, slot, rest){
        const answer = yield { entry: guest.method(object, slot), args: [object, ...rest],
            ...(thread === undefined ? {} : { thread }) };
        return answer >>> 0;
    };
    /** Steps through promises, for what no handler answers with. @param {Steps} steps */
    const stepped = steps=>stepsThroughPromises(steps,
        /** @type {NonNullable<DeviceHost['callGuest']>} */ (host.callGuest));
    /**
     * What a handler answers with for steps: the bridge's to run in the slice,
     * or a promise where the host has no bridge to.
     *
     * @param {Steps} steps
     */
    const answerWith = steps=>(host.drive ? host.drive(steps) : stepped(steps));
    /**
     * The transforms of screen space: a pixel of the viewport a unit, its centre
     * half a pixel in, y down.
     *
     * @param {number} device @param {any} thread
     * @returns {Steps}
     */
    const toPixels = function*(device, thread){
        const heap = /** @type {NonNullable<DeviceHost['heap']>} */ (host.heap);
        const scratch = heap.allocate(64);
        if (scratch === 0)
        {
            return E_OUTOFMEMORY;
        }
        try
        {
            yield* methodStep(thread, device, DEVICE.GetViewport, [scratch]);
            const [x, y, width, height] = [0, 4, 8, 12].map(o=>guest.u32(scratch + o));
            const [near, far] = [16, 20].map(o=>guest.f32(scratch + o));
            const depth = far === near ? 1 : far - near;
            const matrix = (/** @type {readonly number[]} */ m)=>m.forEach((value, i)=>
                guest.setF32(scratch + i * 4, value));
            matrix(IDENTITY);
            yield* methodStep(thread, device, DEVICE.SetTransform, [WORLD, scratch]);
            yield* methodStep(thread, device, DEVICE.SetTransform, [VIEW, scratch]);
            matrix([2 / width, 0, 0, 0, 0, -2 / height, 0, 0, 0, 0, 1 / depth, 0,
                -(2 * x + width + 1) / width, (2 * y + height + 1) / height, -near / depth, 1]);
            return yield* methodStep(thread, device, DEVICE.SetTransform, [PROJECTION, scratch]);
        }
        finally
        {
            heap.free(scratch);
        }
    };

    return { answerWith, lockedBox, lockedRect, method, methodStep, pointer, stepped, toPixels };
}
