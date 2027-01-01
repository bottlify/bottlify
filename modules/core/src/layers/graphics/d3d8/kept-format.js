/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the GPU keeps of a surface whose format it has not: said once a format by the device that
 * makes the surface, whichever renderer draws it. Both keep the same.
 */

import { D3DFMT, D3DPOOL, FORMAT_INFO } from '../d3d9/constants.js';

/** What a wide format is kept in, by its channels there.
 * @type {Readonly<Record<number, string>>} */
export const HALF_FORMAT = Object.freeze({ 1: 'r16float', 2: 'rg16float', 4: 'rgba16float' });
/** @param {import('../d3d9/constants.js').WideFormat} wide @returns {number} channels on the GPU */
export const keptChannels = wide=>(wide.luminance ? 4 : wide.channels);

/** Whether a 32-bit float surface is filtered and blended, as a half float is everywhere: it keeps
 * its 32 bits only there.
 * @param {{ hasFeature?: (name: string) => boolean } | undefined} backend */
export const keepsFloat32 = backend=>backend?.hasFeature?.('float32-filterable') === true
    && backend.hasFeature('float32-blendable') === true;

/** A format's name, as a report has it. @param {number} format */
const nameOf = format=>{
    for (const name in D3DFMT)
    {
        if (D3DFMT[/** @type {keyof typeof D3DFMT} */ (name)] === format)
        {
            return name;
        }
    }
    return `format ${format}`;
};

/**
 * What a surface of `format` loses on the GPU, or null for nothing.
 *
 * @param {number} format @param {boolean} float32  as `keepsFloat32` says
 */
export function lostOf(format, float32){
    if (format === D3DFMT.A2R10G10B10)
    {
        return 'a surface of A2R10G10B10 is kept at eight bits a colour channel: two of every ten'
            + ' are lost';
    }
    const wide = FORMAT_INFO[format]?.wide;
    if (!wide || wide.stored === 'half' || (float32 && wide.stored === 'float'))
    {
        return null;
    }
    const name = nameOf(format);
    const kept = HALF_FORMAT[keptChannels(wide)];
    return wide.stored === 'float' ? `a surface of ${name} is kept at half precision (${kept})`
        : `a surface of ${name} is kept as half floats (${kept}): eleven significant bits rather`
            + ' than sixteen, and a draw\'s values outside 0..1 are kept until a read-back clamps'
            + ' them';
}

/**
 * Says it of each surface a device makes that the GPU is to keep: one of the program's own memory
 * alone loses nothing.
 *
 * @param {{ divergence?: ((api: string, detail: string) => void) | null, keepsFloat32?: boolean,
 *     backend?: any }} services
 * @returns {(format: number, pool: number) => void}
 */
export function saysLost({ divergence, keepsFloat32: kept, backend }){
    /** @type {Set<number>} */
    const said = new Set();
    const float32 = kept ?? keepsFloat32(backend);
    return (format, pool)=>{
        if (!divergence || said.has(format) || pool === D3DPOOL.SYSTEMMEM
            || pool === D3DPOOL.SCRATCH)
        {
            return;
        }
        said.add(format);
        const lost = lostOf(format, float32);
        lost && divergence('Direct3D', lost);
    };
}
