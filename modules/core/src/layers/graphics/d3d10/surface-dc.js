/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A texture's pixels where GDI draws into them (IDXGISurface1::GetDC): those of a staging texture
 * like it, in the program's memory. It is made, copied and mapped by the device's own calls, as a
 * program would, so that a device drawn elsewhere is told of each.
 */

import {
    D3D10_CPU_ACCESS, D3D10_MAP, D3D10_USAGE, DXGI_ERROR_INVALID_CALL, S_OK,
} from './constants.js';

/**
 * @typedef {{ hr: number, address: number, rowPitch: number }} Opened
 */

/** A rectangle GDI drew nothing in. */
export const NOWHERE = Object.freeze({ left: 0, top: 0, right: 0, bottom: 0 });

/** What is open, by texture. @type {WeakMap<object, { device: any, staging: any }>} */
const open = new WeakMap();

/** @param {number} hr @returns {Opened} */
// cold: a device context asked for.
const refused = hr=>({ hr, address: 0, rowPitch: 0 });

/**
 * Opens a texture to GDI.
 *
 * @param {any} texture @param {boolean} discard  the program gives up what it holds
 * @returns {Opened | Promise<Opened>}  once what the GPU drew is there
 */
export function openSurface(texture, discard){
    const hr = texture.OpenDC();
    if (hr !== S_OK)
    {
        return refused(hr);
    }
    /** @type {{ device?: any }} */
    const held = {};
    texture.GetDevice(held);
    const { device } = held;
    /** @type {{ resource?: any }} */
    const made = {};
    // cold: a device context asked for.
    const failed = device.CreateTexture2D({ ...texture.desc, Usage: D3D10_USAGE.STAGING,
        BindFlags: 0, CPUAccessFlags: D3D10_CPU_ACCESS.READ | D3D10_CPU_ACCESS.WRITE,
        MiscFlags: 0 }, null, made);
    if (failed !== S_OK)
    {
        texture.CloseDC();
        device.release();
        return refused(failed);
    }
    const staging = made.resource;
    open.set(texture, { device, staging });
    discard || device.CopyResource(staging, texture);
    const waiting = discard ? null : staging.pendingReadback?.() ?? null;
    // cold: as above.
    return waiting ? waiting.then(()=>mapped(texture, staging)) : mapped(texture, staging);
}

/** @param {any} texture @param {any} staging @returns {Opened | Promise<Opened>} */
function mapped(texture, staging){
    /** @type {{ pData?: number, rowPitch?: number }} */
    const held = {};
    const answer = (/** @type {number} */ hr)=>{
        if (hr === S_OK && typeof held.pData === 'number')
        {
            // cold: as above.
            return { hr, address: held.pData, rowPitch: held.rowPitch ?? 0 };
        }
        ended(texture);
        return refused(hr === S_OK ? DXGI_ERROR_INVALID_CALL : hr);
    };
    const made = staging.Map(0, D3D10_MAP.READ_WRITE, 0, held);
    return typeof made?.then === 'function' ? made.then(answer) : answer(made);
}

/** @param {any} texture */
function ended(texture){
    const { device, staging } = /** @type {{ device: any, staging: any }} */ (open.get(texture));
    open.delete(texture);
    staging.release();
    device.release();
    texture.CloseDC();
}

/**
 * GDI is done: what it drew is the texture's.
 *
 * @param {any} texture
 * @param {{ left: number, top: number, right: number, bottom: number } | null} [dirty]  all that
 *     it drew into, as the program says; null for anywhere
 * @returns {number}
 */
export function closeSurface(texture, dirty = null){
    const held = open.get(texture);
    if (!held)
    {
        return DXGI_ERROR_INVALID_CALL;
    }
    held.staging.Unmap(0);
    const { Width, Height } = texture.desc;
    const left = Math.max(0, dirty?.left ?? 0);
    const top = Math.max(0, dirty?.top ?? 0);
    const right = Math.min(Width, dirty?.right ?? Width);
    const bottom = Math.min(Height, dirty?.bottom ?? Height);
    if (left < right && top < bottom)
    {
        // cold: a device context let go of.
        held.device.CopySubresourceRegion(texture, 0, left, top, 0, held.staging, 0,
            { left, top, front: 0, right, bottom, back: 1 });
    }
    ended(texture);
    return S_OK;
}
