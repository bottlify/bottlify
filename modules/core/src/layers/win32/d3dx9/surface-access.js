/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { DEVICE, POINTER_BYTES, SURFACE, SURFACE_DESC_BYTES, UNKNOWN_RELEASE } from './device.js';

/**
 * A program's surface where its own lock will not do: one on the device is read and written
 * through a surface in system memory, which the device copies it to or from.
 */

const D3D_OK = 0;
const D3DERR_INVALIDCALL = 0x8876086c;
const E_OUTOFMEMORY = 0x8007000e;
const D3DLOCK_READONLY = 0x10;
const D3DUSAGE_RENDERTARGET = 0x1;
const D3DPOOL_DEFAULT = 0;
const D3DPOOL_SYSTEMMEM = 2;

/**
 * What of a surface is read or written; `drawn`: it is a render target of the default pool.
 *
 * @typedef {{ format: number, width: number, height: number, drawn?: boolean }} SurfaceArea
 */
/** @typedef {(object: number, slot: number, rest: number[]) => Promise<number>} GuestMethod */

/** @param {import('./device.js').DeviceHost} host */
export function createSurfaceAccess(host){
    const { guest } = host;

    /**
     * What `use` answers with a surface's device, held for it.
     *
     * @param {GuestMethod} method @param {number} surface
     * @param {(device: number) => Promise<number>} use
     * @returns {Promise<number>}
     */
    const onDeviceOf = async(method, surface, use)=>{
        const heap = /** @type {NonNullable<import('./device.js').DeviceHost['heap']>} */ (host.heap);
        const room = heap.allocate(POINTER_BYTES);
        if (room === 0)
        {
            return E_OUTOFMEMORY;
        }
        guest.setPtr(room, 0);
        const answer = await method(surface, SURFACE.GetDevice, [room]);
        const device = answer === D3D_OK ? guest.ptr(room) : 0;
        heap.free(room);
        if (device === 0)
        {
            return answer === D3D_OK ? D3DERR_INVALIDCALL : answer;
        }
        try
        {
            return await use(device);
        }
        finally
        {
            await method(device, UNKNOWN_RELEASE, []);
        }
    };

    /**
     * A system-memory surface made on a surface's device, for `use` to carry bytes through where
     * the surface will not lock, and let go of after.
     *
     * @param {GuestMethod} method @param {number} surface
     * @param {{ format: number, width: number, height: number }} of  what is made
     * @param {(device: number, copy: number, room: number) => Promise<number>} use  `room`: 8 bytes
     */
    const withCopy = async(method, surface, { width, height, format }, use)=>{
        const heap = /** @type {NonNullable<import('./device.js').DeviceHost['heap']>} */ (host.heap);
        // The device's pointer, the copy's, and the room.
        const scratch = heap.allocate(3 * POINTER_BYTES + 8);
        if (scratch === 0)
        {
            return E_OUTOFMEMORY;
        }
        const made = scratch + POINTER_BYTES;
        let device = 0;
        let copy = 0;
        try
        {
            guest.setPtr(scratch, 0);
            let answer = await method(surface, SURFACE.GetDevice, [scratch]);
            device = answer === D3D_OK ? guest.ptr(scratch) : 0;
            if (device === 0)
            {
                return answer === D3D_OK ? D3DERR_INVALIDCALL : answer;
            }
            guest.setPtr(made, 0);
            answer = await method(device, DEVICE.CreateOffscreenPlainSurface,
                [width, height, format, D3DPOOL_SYSTEMMEM, made, 0]);
            copy = answer === D3D_OK ? guest.ptr(made) : 0;
            if (copy === 0)
            {
                return answer === D3D_OK ? D3DERR_INVALIDCALL : answer;
            }
            return await use(device, copy, made + POINTER_BYTES);
        }
        finally
        {
            if (copy !== 0)
            {
                await method(copy, UNKNOWN_RELEASE, []);
            }
            if (device !== 0)
            {
                await method(device, UNKNOWN_RELEASE, []);
            }
            heap.free(scratch);
        }
    };

    /**
     * Writes an area of a surface that will not lock: into a copy, put onto the area's corner by
     * UpdateSurface.
     *
     * @param {GuestMethod} method @param {number} dest @param {number} destRect
     * @param {{ format: number, width: number, height: number }} to
     * @param {number} locked  Room for a D3DLOCKED_RECT.
     * @param {() => void} fill  Writes the rows into what is locked there.
     */
    const throughCopy = (method, dest, destRect, to, locked, fill)=>withCopy(method, dest, to,
        async(device, copy, corner)=>{
            const answer = await method(copy, SURFACE.LockRect, [locked, 0, 0]);
            if (answer !== D3D_OK)
            {
                return answer;
            }
            try
            {
                fill();
            }
            finally
            {
                await method(copy, SURFACE.UnlockRect, []);
            }
            guest.set32s(corner, destRect === 0
                ? [0, 0] : [guest.u32(destRect) | 0, guest.u32(destRect + 4) | 0]);
            return method(device, DEVICE.UpdateSurface, [copy, 0, dest, corner]);
        });

    /**
     * Reads a surface that will not lock, a render target's: all of it into a copy, by way of a
     * plain target where it is one of several samples a texel or no target itself, and `take` with
     * the copy locked.
     *
     * @param {GuestMethod} method @param {number} source @param {number} sourceRect
     * @param {number} scratch @param {() => void} take
     */
    const readThroughCopy = async(method, source, sourceRect, scratch, take)=>{
        const whole = await surfaceArea(method, scratch, source, 0);
        if (typeof whole === 'number')
        {
            return whole;
        }
        return withCopy(method, source, whole, async(device, copy, room)=>{
            let answer = await method(device, DEVICE.GetRenderTargetData, [source, copy]);
            if (answer !== D3D_OK)
            {
                guest.setPtr(room, 0);
                answer = await method(device, DEVICE.CreateRenderTarget,
                    [whole.width, whole.height, whole.format, 0, 0, 0, room, 0]);
                const plain = answer === D3D_OK ? guest.ptr(room) : 0;
                if (plain === 0)
                {
                    return answer === D3D_OK ? D3DERR_INVALIDCALL : answer;
                }
                try
                {
                    answer = await method(device, DEVICE.StretchRect, [source, 0, plain, 0, 0]);
                    answer = answer === D3D_OK
                        ? await method(device, DEVICE.GetRenderTargetData, [plain, copy]) : answer;
                }
                finally
                {
                    await method(plain, UNKNOWN_RELEASE, []);
                }
            }
            answer = answer === D3D_OK ? await method(copy, SURFACE.LockRect,
                [scratch + SURFACE_DESC_BYTES, sourceRect, D3DLOCK_READONLY]) : answer;
            if (answer !== D3D_OK)
            {
                return answer;
            }
            try
            {
                take();
            }
            finally
            {
                await method(copy, SURFACE.UnlockRect, []);
            }
            return D3D_OK;
        });
    };

    /**
     * A surface's format and the size of a rectangle of it, the whole surface
     * for a null one, and whether it is a render target of the default pool.
     *
     * @param {GuestMethod} method @param {number} scratch
     * @param {number} surface @param {number} rect
     */
    const surfaceArea = async(method, scratch, surface, rect)=>{
        const answer = await method(surface, SURFACE.GetDesc, [scratch]);
        if (answer !== D3D_OK)
        {
            return answer;
        }
        const format = guest.u32(scratch);
        const drawn = (guest.u32(scratch + 8) & D3DUSAGE_RENDERTARGET) !== 0
            && guest.u32(scratch + 12) === D3DPOOL_DEFAULT;
        const [left, top, right, bottom] = rect === 0
            ? [0, 0, guest.u32(scratch + 24), guest.u32(scratch + 28)]
            : [0, 4, 8, 12].map(at=>guest.u32(rect + at));
        return { format, width: right - left, height: bottom - top, drawn };
    };

    return { onDeviceOf, readThroughCopy, surfaceArea, throughCopy };
}
