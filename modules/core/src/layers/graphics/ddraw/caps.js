/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Which surfaces can back a 3D device. The caps are judged first and the palette second: with caps
 * that will not do the palette is never looked at, and it is before the memory it all lies in.
 */

import {
    DDERR_INVALIDCAPS, DDERR_NOPALETTEATTACHED, DDPF_PALETTEINDEXED_ANY, DDSCAPS_3DDEVICE,
    DDSCAPS_SYSTEMMEMORY, DDSCAPS_ZBUFFER, DD_OK,
} from './constants.js';

/** A surface that is not in video memory but is asked to be a device target. */
export const D3DERR_SURFACENOTINVIDMEM = 0x88760000 + 747;

/**
 * Whether a surface can back a 3D device, and why not when it cannot.
 *
 * @param {{ caps: number, pixelFormatFlags: number, hasPalette: boolean }} surface
 * @param {boolean} hardware  A software rasteriser draws into system memory,
 *     so only a hardware device refuses a target there.
 * @returns {number}
 */
export function validateDeviceTarget(surface, hardware){
    if (!(surface.caps & DDSCAPS_3DDEVICE) || (surface.caps & DDSCAPS_ZBUFFER))
    {
        return DDERR_INVALIDCAPS;
    }
    if ((surface.pixelFormatFlags & DDPF_PALETTEINDEXED_ANY) && !surface.hasPalette)
    {
        return DDERR_NOPALETTEATTACHED;
    }
    if (hardware && (surface.caps & DDSCAPS_SYSTEMMEMORY))
    {
        return D3DERR_SURFACENOTINVIDMEM;
    }
    return DD_OK;
}
