/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { DEVICE, SURFACE, UNKNOWN_ADDREF, UNKNOWN_RELEASE, createDeviceCalls } from './device.js';

/**
 * A scene drawn into a surface of the program's, for ID3DXRenderToSurface and
 * ID3DXRenderToEnvMap: begin points the device at it, with a depth surface where one was
 * asked for, and end puts the device's target, depth surface and viewport back.
 *
 * A surface that is no render target is drawn through a lockable one of its size and
 * format, copied into it at the end as D3DXLoadSurfaceFromSurface copies.
 */

const D3D_OK = 0;
const D3DERR_INVALIDCALL = 0x8876086c;
const E_OUTOFMEMORY = 0x8007000e;
const D3DUSAGE_RENDERTARGET = 0x1;
const D3DX_FILTER_NONE = 1;
/** D3DSURFACE_DESC, then three pointers, then a D3DVIEWPORT9. */
const SCRATCH_BYTES = 32 + 3 * 8 + 24;

/**
 * @typedef {{ width: number, height: number, format: number, depthStencil: number,
 *     depthFormat: number }} SceneDesc  What the surface has to be, and the depth beside it.
 * @typedef {{ target: number, depth: number, viewport: number[] }} Kept
 * @typedef {{ desc: SceneDesc, device: number, inScene: boolean, kept: Kept | null,
 *     surface: number, ownTarget: number, ownDepth: number }} SceneState
 */

/** @returns {Omit<SceneState, 'desc' | 'device'>} */
export const noScene = ()=>({ inScene: false, kept: null, surface: 0, ownTarget: 0, ownDepth: 0 });

/** `thread`: whose call it answers, given where something was awaited before.
 * @typedef {(args: number[], thread?: any) => number | Promise<number>} LoadSurface */

/**
 * @param {import('./device-object.js').DeviceObjectHost} host
 * @param {LoadSurface} loadSurface
 *     D3DXLoadSurfaceFromSurface, for a surface drawn through a target of D3DX's own.
 */
export function createSurfaceScenes(host, loadSurface){
    const { method } = createDeviceCalls(host);
    const { guest } = host;
    const heap = ()=>/** @type {NonNullable<import('./device.js').DeviceHost['heap']>} */ (
        host.heap);

    /**
     * Whether a viewport lies in the surface; a part of one only where the device draws
     * into the surface itself.
     *
     * @param {number} at @param {SceneDesc} desc @param {boolean} isTarget
     */
    const fits = (at, { width, height }, isTarget)=>{
        const [x, y, w, h] = [0, 4, 8, 12].map(o=>guest.u32(at + o));
        return x + w <= width && y + h <= height
            && (isTarget || (x === 0 && y === 0 && w === width && h === height));
    };

    /**
     * @param {SceneState} state @param {number} surface
     * @param {number} viewport  Where the program's is, or 0. @param {any} thread
     * @returns {Promise<number>}
     */
    const begin = async(state, surface, viewport, thread)=>{
        state.inScene = true;
        await null;
        const scratch = heap().allocate(SCRATCH_BYTES);
        if (scratch === 0)
        {
            state.inScene = false;
            return E_OUTOFMEMORY;
        }
        let answer;
        try
        {
            answer = await enter(state, surface, viewport, scratch, thread);
        }
        finally
        {
            heap().free(scratch);
        }
        if (answer !== D3D_OK)
        {
            await leave(state, thread);
        }
        return answer;
    };

    /**
     * @param {SceneState} state @param {number} surface @param {number} viewport
     * @param {number} scratch @param {any} thread
     * @returns {Promise<number>}
     */
    const enter = async(state, surface, viewport, scratch, thread)=>{
        /** @param {number} slot @param {number[]} rest */
        const call = (slot, rest)=>method(thread, state.device, slot, rest);
        const { desc } = state;
        // The surfaces' pointers, each with room for either width.
        const [targetOut, depthOut, madeOut] = [32, 40, 48].map(at=>scratch + at);
        const view = scratch + 56;
        const described = await method(thread, surface, SURFACE.GetDesc, [scratch]);
        if (described !== D3D_OK)
        {
            return described;
        }
        const isTarget = (guest.u32(scratch + 8) & D3DUSAGE_RENDERTARGET) !== 0;
        if (guest.u32(scratch) !== desc.format || guest.u32(scratch + 24) !== desc.width
            || guest.u32(scratch + 28) !== desc.height
            || (viewport !== 0 && !fits(viewport, desc, isTarget)))
        {
            return D3DERR_INVALIDCALL;
        }
        [targetOut, depthOut, madeOut].forEach(at=>guest.setPtr(at, 0));
        await call(DEVICE.GetRenderTarget, [0, targetOut]);
        await call(DEVICE.GetDepthStencilSurface, [depthOut]);
        await call(DEVICE.GetViewport, [view]);
        state.kept = { target: guest.ptr(targetOut), depth: guest.ptr(depthOut),
            viewport: Array.from({ length: 6 }, (_, i)=>guest.u32(view + i * 4)) };
        await method(thread, surface, UNKNOWN_ADDREF, []);
        state.surface = surface;
        /** @param {number} slot @param {number} format @param {number} last */
        const made = async(slot, format, last)=>{
            guest.setPtr(madeOut, 0);
            return await call(slot, [desc.width, desc.height, format, 0, 0, last, madeOut, 0]);
        };
        if (!isTarget)
        {
            // Lockable, so that it can be copied from.
            const refused = await made(DEVICE.CreateRenderTarget, desc.format, 1);
            if (refused !== D3D_OK)
            {
                return refused;
            }
            state.ownTarget = guest.ptr(madeOut);
        }
        if (desc.depthStencil)
        {
            const refused = await made(DEVICE.CreateDepthStencilSurface, desc.depthFormat, 1);
            if (refused !== D3D_OK)
            {
                return refused;
            }
            state.ownDepth = guest.ptr(madeOut);
        }
        await call(DEVICE.SetRenderTarget, [0, state.ownTarget || surface]);
        await call(DEVICE.SetDepthStencilSurface, [state.ownDepth]);
        if (viewport !== 0)
        {
            await call(DEVICE.SetViewport, [viewport]);
        }
        return call(DEVICE.BeginScene, []);
    };

    /** The device as begin found it. @param {SceneState} state @param {any} thread */
    const leave = async(state, thread)=>{
        const { kept, device } = state;
        if (kept)
        {
            await method(thread, device, DEVICE.SetRenderTarget, [0, kept.target]);
            await method(thread, device, DEVICE.SetDepthStencilSurface, [kept.depth]);
            const view = heap().allocate(24);
            if (view !== 0)
            {
                guest.set32s(view, kept.viewport);
                await method(thread, device, DEVICE.SetViewport, [view]);
                heap().free(view);
            }
        }
        await letGo(state, thread);
    };

    /**
     * What a scene holds released, and nothing put back: what an object let go in the
     * middle of its scene does.
     *
     * @param {SceneState} state @param {any} thread
     */
    const letGo = async(state, thread)=>{
        const held = [state.kept?.target ?? 0, state.kept?.depth ?? 0, state.surface,
            state.ownTarget, state.ownDepth];
        Object.assign(state, noScene());
        for (const object of held)
        {
            if (object !== 0)
            {
                await method(thread, object, UNKNOWN_RELEASE, []);
            }
        }
    };

    /**
     * The scene ended, a target of D3DX's own copied into the program's surface, and the
     * device put back.
     *
     * @param {SceneState} state @param {any} thread
     * @returns {Promise<number>}
     */
    const end = async(state, thread)=>{
        await null;
        let answer = await method(thread, state.device, DEVICE.EndScene, []);
        if (state.ownTarget !== 0)
        {
            const copied = await loadSurface([state.surface, 0, 0, state.ownTarget, 0, 0,
                D3DX_FILTER_NONE, 0], thread);
            answer = answer === D3D_OK ? copied >>> 0 : answer;
        }
        await leave(state, thread);
        return answer;
    };

    return { begin, end, letGo };
}
