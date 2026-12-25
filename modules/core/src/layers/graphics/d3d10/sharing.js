/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a share (`internal/sharing.js`) is to Direct3D 10: how it describes a texture of
 * Direct3D 9's, and the keyed mutex. That is one key, and the device whose object holds it:
 * acquired with the key it was last released with (zero at first), and abandoned when the object
 * that held it goes (test_keyed_mutex).
 */

import { deadlineOf } from '@bottlify/cellar';
import { timerAt } from '@bottlify/cellar/advanced';
import { wake } from '../internal/sharing.js';
import {
    D3D10_BIND, D3D10_RESOURCE_MISC, D3D10_USAGE, DXGI_ERROR_INVALID_CALL, DXGI_FORMAT, S_OK,
} from './constants.js';

/** @typedef {import('../internal/sharing.js').Share} Share */

const WAIT_ABANDONED = 0x80;
const WAIT_TIMEOUT = 0x102;
const INFINITE = 0xffffffff;

/**
 * The formats both name, by D3DFORMAT, where the GPU keeps a surface of either as the same
 * texture: BGRA alone of the eight-bit ones (test_shared_resource_d3d9, d3d11).
 */
const DXGI_OF = Object.freeze({ 21: DXGI_FORMAT.B8G8R8A8_UNORM, 22: DXGI_FORMAT.B8G8R8X8_UNORM,
    113: DXGI_FORMAT.R16G16B16A16_FLOAT });

/** @param {number} format  a DXGI_FORMAT @returns {number} its D3DFORMAT, or 0 */
export const d3dFormatOf = format=>Number(Object.entries(DXGI_OF)
    .find(([, one])=>one === format)?.[0] ?? 0);

/**
 * A texture of Direct3D 9's as Direct3D 10 describes it, or null where it has no format for it.
 *
 * @param {number} width @param {number} height @param {number} levels @param {number} format
 */
export const describedShare = (width, height, levels, format)=>{
    const Format = /** @type {Record<number, number>} */ (DXGI_OF)[format];
    return Format === undefined ? null : Object.freeze({
        Width: width, Height: height, MipLevels: levels, ArraySize: 1, Format,
        SampleDesc: Object.freeze({ Count: 1, Quality: 0 }), Usage: D3D10_USAGE.DEFAULT,
        BindFlags: D3D10_BIND.SHADER_RESOURCE | D3D10_BIND.RENDER_TARGET, CPUAccessFlags: 0,
        MiscFlags: D3D10_RESOURCE_MISC.SHARED });
};

/**
 * IDXGIKeyedMutex::AcquireSync for a device's object.
 *
 * @param {Share} share @param {any} device @param {number} key @param {number} milliseconds
 * @param {(ms: number, then: () => void) => void | { clear: () => void }} [later]
 * @returns {number | Promise<number>}
 */
export function acquireSync(share, device, key, milliseconds, later = defaultLater){
    const mutex = /** @type {NonNullable<Share['mutex']>} */ (share.mutex);
    const now = ()=>{
        if (mutex.abandoned)
        {
            return WAIT_ABANDONED;
        }
        if (mutex.owner === device)
        {
            return DXGI_ERROR_INVALID_CALL;
        }
        if (mutex.owner === null && mutex.key === key)
        {
            mutex.owner = device;
            return S_OK;
        }
        return null;
    };
    const answer = now();
    if (answer !== null || milliseconds === 0)
    {
        return answer ?? WAIT_TIMEOUT;
    }
    return new Promise(resolve=>{
        let done = false;
        /** @type {ReturnType<typeof later>} */
        let watch;
        const settle = (/** @type {number} */ hr)=>{
            if (!done)
            {
                done = true;
                watch?.clear();
                mutex.waiters.delete(check);
                resolve(hr);
            }
        };
        const check = ()=>{
            const hr = now();
            if (hr !== null)
            {
                settle(hr);
            }
        };
        mutex.waiters.add(check);
        if ((milliseconds >>> 0) !== INFINITE)
        {
            watch = later(milliseconds >>> 0, ()=>settle(WAIT_TIMEOUT));
        }
    });
}

/**
 * IDXGIKeyedMutex::ReleaseSync: only the device that holds it lets it go,
 * with any key.
 *
 * @param {Share} share @param {any} device @param {number} key
 * @returns {number}
 */
export function releaseSync(share, device, key){
    const mutex = /** @type {NonNullable<Share['mutex']>} */ (share.mutex);
    if (mutex.abandoned || mutex.owner !== device)
    {
        return DXGI_ERROR_INVALID_CALL;
    }
    mutex.owner = null;
    mutex.key = key;
    wake(mutex);
    return S_OK;
}

/** @param {number} ms @param {() => void} then */
function defaultLater(ms, then){
    return timerAt(deadlineOf(ms), then);
}
