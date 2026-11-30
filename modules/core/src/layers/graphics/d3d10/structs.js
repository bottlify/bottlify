/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The DXGI structures a program hands to `CreateSwapChain`, laid out the way it
 * compiled them.
 *
 * These are easier than the older APIs' descriptors in exactly one way and
 * harder in another. Easier: there are no unions and no `dwSize` version tag,
 * because DXGI never shipped a second layout for any of them -- a later
 * revision got a new structure and a new interface instead. Harder: they nest,
 * and the nesting is what the offsets have to get right. `DXGI_SWAP_CHAIN_DESC`
 * begins with a whole `DXGI_MODE_DESC`, which itself begins with two counts and
 * then a `DXGI_RATIONAL`, so `Format` sits sixteen bytes in rather than eight,
 * and a reader who counted the mode description as four fields puts every
 * following field one slot early.
 *
 * Every member of all three is a 32-bit quantity on the 32-bit ABI these run
 * under, so no field needs padding and the sizes are exactly the sums.
 *
 * The view descriptions at the end are Direct3D's, not DXGI's, and they are
 * the exception: a union, read by the dimension that names its members.
 */

import {
    D3D10_1_SRV_DIMENSION, D3D10_DSV_DIMENSION, D3D10_RTV_DIMENSION, D3D10_SRV_DIMENSION,
    D3D11_UAV_DIMENSION,
} from './constants.js';

/** DXGI_RATIONAL: the refresh rate, as a fraction rather than a number. */
const DXGI_RATIONAL = Object.freeze({
    Numerator: 0x00,
    Denominator: 0x04,
    SIZE: 0x08,
});

export const DXGI_SAMPLE_DESC = Object.freeze({
    Count: 0x00,
    Quality: 0x04,
    SIZE: 0x08,
});

export const DXGI_MODE_DESC = Object.freeze({
    Width: 0x00,
    Height: 0x04,
    RefreshRate: 0x08,
    Format: 0x10,
    ScanlineOrdering: 0x14,
    Scaling: 0x18,
    SIZE: 0x1c,
});

export const DXGI_SWAP_CHAIN_DESC = Object.freeze({
    BufferDesc: 0x00,
    SampleDesc: 0x1c,
    BufferUsage: 0x24,
    BufferCount: 0x28,
    OutputWindow: 0x2c,
    Windowed: 0x30,
    SwapEffect: 0x34,
    Flags: 0x38,
    SIZE: 0x3c,
});

/** The same in a 64-bit process: OutputWindow an HWND, eight bytes on an eight-byte boundary. */
const DXGI_SWAP_CHAIN_DESC_64 = Object.freeze({
    ...DXGI_SWAP_CHAIN_DESC,
    OutputWindow: 0x30,
    Windowed: 0x38,
    SwapEffect: 0x3c,
    Flags: 0x40,
    SIZE: 0x48,
});

/** @param {Port} port  the process's width picks the layout */
const swapChainLayout = port=>(port.pointerSize === 8 ? DXGI_SWAP_CHAIN_DESC_64
    : DXGI_SWAP_CHAIN_DESC);

/** @typedef {import('../../../system/port.js').Port} Port */

/**
 * @typedef {Object} SampleFields
 * @property {number} count
 * @property {number} quality
 */

/**
 * @typedef {Object} ModeFields
 * @property {number} width
 * @property {number} height
 * @property {number} refreshNumerator
 * @property {number} refreshDenominator
 * @property {number} format
 * @property {number} scanlineOrdering
 * @property {number} scaling
 */

/**
 * @typedef {Object} SwapChainFields
 * @property {ModeFields} bufferDesc
 * @property {SampleFields} sampleDesc
 * @property {number} bufferUsage
 * @property {number} bufferCount
 * @property {number} outputWindow
 * @property {boolean} windowed
 * @property {number} swapEffect
 * @property {number} flags
 * @property {boolean} [stereo]     DXGI_SWAP_CHAIN_DESC1's: a stereo chain.
 * @property {number} [scaling1]    DXGI_SWAP_CHAIN_DESC1's DXGI_SCALING.
 * @property {number} [alphaMode]   DXGI_SWAP_CHAIN_DESC1's DXGI_ALPHA_MODE.
 */

/**
 * @param {Port} port
 * @param {number} address
 * @returns {SampleFields}
 */
export function readSampleDesc(port, address){
    return {
        count: port.u32(address + DXGI_SAMPLE_DESC.Count),
        quality: port.u32(address + DXGI_SAMPLE_DESC.Quality),
    };
}

/**
 * @param {Port} port
 * @param {number} address
 * @param {SampleFields} sample
 */
export function writeSampleDesc(port, address, sample){
    port.set32(address + DXGI_SAMPLE_DESC.Count, sample.count);
    port.set32(address + DXGI_SAMPLE_DESC.Quality, sample.quality);
}

/**
 * @param {Port} port
 * @param {number} address
 * @returns {ModeFields}
 */
export function readModeDesc(port, address){
    const rate = address + DXGI_MODE_DESC.RefreshRate;
    return {
        width: port.u32(address + DXGI_MODE_DESC.Width),
        height: port.u32(address + DXGI_MODE_DESC.Height),
        refreshNumerator: port.u32(rate + DXGI_RATIONAL.Numerator),
        refreshDenominator: port.u32(rate + DXGI_RATIONAL.Denominator),
        format: port.u32(address + DXGI_MODE_DESC.Format),
        scanlineOrdering: port.u32(address + DXGI_MODE_DESC.ScanlineOrdering),
        scaling: port.u32(address + DXGI_MODE_DESC.Scaling),
    };
}

/**
 * @param {Port} port
 * @param {number} address
 * @param {ModeFields} mode
 */
export function writeModeDesc(port, address, mode){
    const rate = address + DXGI_MODE_DESC.RefreshRate;
    port.set32(address + DXGI_MODE_DESC.Width, mode.width);
    port.set32(address + DXGI_MODE_DESC.Height, mode.height);
    port.set32(rate + DXGI_RATIONAL.Numerator, mode.refreshNumerator);
    port.set32(rate + DXGI_RATIONAL.Denominator, mode.refreshDenominator);
    port.set32(address + DXGI_MODE_DESC.Format, mode.format);
    port.set32(address + DXGI_MODE_DESC.ScanlineOrdering, mode.scanlineOrdering);
    port.set32(address + DXGI_MODE_DESC.Scaling, mode.scaling);
}

/**
 * @param {Port} port
 * @param {number} address
 * @returns {SwapChainFields}
 */
export function readSwapChainDesc(port, address){
    const layout = swapChainLayout(port);
    return {
        bufferDesc: readModeDesc(port, address + layout.BufferDesc),
        sampleDesc: readSampleDesc(port, address + layout.SampleDesc),
        bufferUsage: port.u32(address + layout.BufferUsage),
        bufferCount: port.u32(address + layout.BufferCount),
        outputWindow: port.ptr(address + layout.OutputWindow),
        // BOOL is a 32-bit int and any non-zero value is true; a program that
        // sets it from a comparison may well pass something other than one.
        windowed: port.u32(address + layout.Windowed) !== 0,
        swapEffect: port.u32(address + layout.SwapEffect),
        flags: port.u32(address + layout.Flags),
    };
}

/**
 * @param {Port} port
 * @param {number} address
 * @param {SwapChainFields} desc
 */
export function writeSwapChainDesc(port, address, desc){
    const layout = swapChainLayout(port);
    writeModeDesc(port, address + layout.BufferDesc, desc.bufferDesc);
    writeSampleDesc(port, address + layout.SampleDesc, desc.sampleDesc);
    port.set32(address + layout.BufferUsage, desc.bufferUsage);
    port.set32(address + layout.BufferCount, desc.bufferCount);
    // An HWND, pointer-sized: written whole.
    port.setPtr(address + layout.OutputWindow, desc.outputWindow);
    port.set32(address + layout.Windowed, desc.windowed ? 1 : 0);
    port.set32(address + layout.SwapEffect, desc.swapEffect);
    port.set32(address + layout.Flags, desc.flags);
}

/**
 * DXGI 1.2's two halves of a swap chain's description -- DXGI_SWAP_CHAIN_DESC1
 * and the optional DXGI_SWAP_CHAIN_FULLSCREEN_DESC -- as the first version's
 * fields: the window is the call's, and a chain with no fullscreen half is
 * windowed.
 *
 * @param {Port} port
 * @param {number} address  DXGI_SWAP_CHAIN_DESC1: width, height, format, stereo,
 *     sample count and quality, usage, count, scaling, swap effect, alpha mode, flags
 * @param {number} fullscreenAt  DXGI_SWAP_CHAIN_FULLSCREEN_DESC, or zero: refresh
 *     numerator and denominator, scanline order, scaling, windowed
 * @returns {SwapChainFields}
 */
export function readSwapChainDesc1(port, address, fullscreenAt){
    const full = (/** @type {number} */ at)=>(fullscreenAt ? port.u32(fullscreenAt + at)
        : 0);
    return {
        bufferDesc: { width: port.u32(address), height: port.u32(address + 4),
            refreshNumerator: full(0), refreshDenominator: full(4), format: port.u32(address + 8),
            scanlineOrdering: full(8),
            scaling: full(12) },
        sampleDesc: { count: port.u32(address + 16), quality: port.u32(address + 20) },
        bufferUsage: port.u32(address + 24),
        bufferCount: port.u32(address + 28),
        outputWindow: 0,
        windowed: fullscreenAt ? full(16) !== 0 : true,
        swapEffect: port.u32(address + 36),
        flags: port.u32(address + 44),
        stereo: port.u32(address + 12) !== 0,
        scaling1: port.u32(address + 32),
        alphaMode: port.u32(address + 40),
    };
}

/**
 * @param {Port} port @param {number} address @param {SwapChainFields} desc
 */
export function writeSwapChainDesc1(port, address, desc){
    [desc.bufferDesc.width, desc.bufferDesc.height, desc.bufferDesc.format, desc.stereo ? 1 : 0,
        desc.sampleDesc.count, desc.sampleDesc.quality, desc.bufferUsage, desc.bufferCount,
        desc.scaling1 ?? 0, desc.swapEffect, desc.alphaMode ?? 0, desc.flags]
        .forEach((value, index)=>port.set32(address + index * 4, value));
}

/**
 * @param {Port} port @param {number} address @param {SwapChainFields} desc
 */
export function writeFullscreenDesc(port, address, desc){
    [desc.bufferDesc.refreshNumerator, desc.bufferDesc.refreshDenominator,
        desc.bufferDesc.scanlineOrdering, desc.bufferDesc.scaling, desc.windowed ? 1 : 0]
        .forEach((value, index)=>port.set32(address + index * 4, value));
}

/**
 * The three view descriptions: a head of `Format` and `ViewDimension`, then a
 * union whose members are those of the dimension the head names -- and only
 * those. A two-dimensional render-target view's union is one `MipSlice`; the
 * dwords after it are whatever the program's stack held, and a reader that
 * takes them as an array range refuses a view Windows makes. The members are
 * listed in the order they sit in the union, every one a 32-bit quantity, so a
 * member's offset is 8 plus four times its place.
 *
 * Direct3D 10.1's shader-resource description is the same structure with one
 * dimension more, the cube array.
 */
const RANGE_1D = Object.freeze(['MipSlice']);
const RANGE_ARRAY = Object.freeze(['MipSlice', 'FirstArraySlice', 'ArraySize']);
/** @type {readonly string[]} */
const RANGE_MS = Object.freeze([]);
const RANGE_MS_ARRAY = Object.freeze(['FirstArraySlice', 'ArraySize']);
const RANGE_BUFFER = Object.freeze(['ElementOffset', 'ElementWidth']);
const SRV_LEVELS = Object.freeze(['MostDetailedMip', 'MipLevels']);
const SRV_ARRAY = Object.freeze(['MostDetailedMip', 'MipLevels', 'FirstArraySlice', 'ArraySize']);
const SRV_CUBE_ARRAY = Object.freeze(['MostDetailedMip', 'MipLevels', 'First2DArrayFace',
    'NumCubes']);
/** Direct3D 11's buffer views past 10's: the elements, and how they are read. */
const RANGE_BUFFER_EX = Object.freeze(['FirstElement', 'NumElements', 'Flags']);
/** A Direct3D 11 depth-stencil view's flags word sits before its union. */
const flagged = (/** @type {readonly string[]} */ members)=>Object.freeze(['Flags', ...members]);

/**
 * @typedef {Object} ViewUnion
 * @property {Readonly<Record<string, number>>} dimensions  The kind's dimension enumeration.
 * @property {Readonly<Record<string, readonly string[]>>} members  Per dimension name.
 * @property {number} size  The whole description's size in bytes.
 */

/** @type {Readonly<Record<string, ViewUnion>>} */
export const VIEW_UNION = Object.freeze({
    RENDER_TARGET: Object.freeze({
        dimensions: D3D10_RTV_DIMENSION,
        members: Object.freeze({
            BUFFER: RANGE_BUFFER,
            TEXTURE1D: RANGE_1D,
            TEXTURE1DARRAY: RANGE_ARRAY,
            TEXTURE2D: RANGE_1D,
            TEXTURE2DARRAY: RANGE_ARRAY,
            TEXTURE2DMS: RANGE_MS,
            TEXTURE2DMSARRAY: RANGE_MS_ARRAY,
            TEXTURE3D: Object.freeze(['MipSlice', 'FirstWSlice', 'WSize']),
        }),
        size: 0x14,
    }),
    DEPTH_STENCIL: Object.freeze({
        dimensions: D3D10_DSV_DIMENSION,
        members: Object.freeze({
            TEXTURE1D: RANGE_1D,
            TEXTURE1DARRAY: RANGE_ARRAY,
            TEXTURE2D: RANGE_1D,
            TEXTURE2DARRAY: RANGE_ARRAY,
            TEXTURE2DMS: RANGE_MS,
            TEXTURE2DMSARRAY: RANGE_MS_ARRAY,
        }),
        size: 0x14,
    }),
    SHADER_RESOURCE: Object.freeze({
        dimensions: D3D10_SRV_DIMENSION,
        members: Object.freeze({
            BUFFER: RANGE_BUFFER,
            TEXTURE1D: SRV_LEVELS,
            TEXTURE1DARRAY: SRV_ARRAY,
            TEXTURE2D: SRV_LEVELS,
            TEXTURE2DARRAY: SRV_ARRAY,
            TEXTURE2DMS: RANGE_MS,
            TEXTURE2DMSARRAY: RANGE_MS_ARRAY,
            TEXTURE3D: SRV_LEVELS,
            TEXTURECUBE: SRV_LEVELS,
        }),
        size: 0x18,
    }),
    SHADER_RESOURCE1: Object.freeze({
        dimensions: D3D10_1_SRV_DIMENSION,
        members: Object.freeze({
            BUFFER: RANGE_BUFFER,
            TEXTURE1D: SRV_LEVELS,
            TEXTURE1DARRAY: SRV_ARRAY,
            TEXTURE2D: SRV_LEVELS,
            TEXTURE2DARRAY: SRV_ARRAY,
            TEXTURE2DMS: RANGE_MS,
            TEXTURE2DMSARRAY: RANGE_MS_ARRAY,
            TEXTURE3D: SRV_LEVELS,
            TEXTURECUBE: SRV_LEVELS,
            TEXTURECUBEARRAY: SRV_CUBE_ARRAY,
        }),
        size: 0x18,
    }),
    // Direct3D 11's: a shader-resource view adds the extended buffer, a
    // depth-stencil view a flags word, and the unordered-access view is new.
    SHADER_RESOURCE11: Object.freeze({
        dimensions: Object.freeze({ ...D3D10_1_SRV_DIMENSION, BUFFEREX: 11 }),
        members: Object.freeze({
            BUFFER: RANGE_BUFFER,
            TEXTURE1D: SRV_LEVELS,
            TEXTURE1DARRAY: SRV_ARRAY,
            TEXTURE2D: SRV_LEVELS,
            TEXTURE2DARRAY: SRV_ARRAY,
            TEXTURE2DMS: RANGE_MS,
            TEXTURE2DMSARRAY: RANGE_MS_ARRAY,
            TEXTURE3D: SRV_LEVELS,
            TEXTURECUBE: SRV_LEVELS,
            TEXTURECUBEARRAY: SRV_CUBE_ARRAY,
            BUFFEREX: RANGE_BUFFER_EX,
        }),
        size: 0x18,
    }),
    DEPTH_STENCIL11: Object.freeze({
        dimensions: D3D10_DSV_DIMENSION,
        members: Object.freeze({
            TEXTURE1D: flagged(RANGE_1D),
            TEXTURE1DARRAY: flagged(RANGE_ARRAY),
            TEXTURE2D: flagged(RANGE_1D),
            TEXTURE2DARRAY: flagged(RANGE_ARRAY),
            TEXTURE2DMS: flagged(RANGE_MS),
            TEXTURE2DMSARRAY: flagged(RANGE_MS_ARRAY),
        }),
        size: 0x18,
    }),
    UNORDERED_ACCESS: Object.freeze({
        dimensions: D3D11_UAV_DIMENSION,
        members: Object.freeze({
            BUFFER: RANGE_BUFFER_EX,
            TEXTURE1D: RANGE_1D,
            TEXTURE1DARRAY: RANGE_ARRAY,
            TEXTURE2D: RANGE_1D,
            TEXTURE2DARRAY: RANGE_ARRAY,
            TEXTURE3D: Object.freeze(['MipSlice', 'FirstWSlice', 'WSize']),
        }),
        size: 0x14,
    }),
});

/**
 * @param {ViewUnion} union
 * @param {number} viewDimension
 * @returns {readonly string[] | null} the union's members for that dimension, or null
 *     for a dimension the kind does not have
 */
function viewUnionMembers(union, viewDimension){
    const entry = Object.entries(union.dimensions).find(([, value])=>value === viewDimension);
    return entry ? union.members[entry[0]] ?? null : null;
}

/**
 * A view description out of guest memory, with the members of its dimension
 * and no others; a dimension the kind does not have reads as the head alone.
 *
 * @param {Port} port
 * @param {number} address
 * @param {ViewUnion} union
 * @returns {Record<string, number>}
 */
export function readViewDesc(port, address, union){
    const ViewDimension = port.u32(address + 4);
    /** @type {Record<string, number>} */
    const desc = { Format: port.u32(address), ViewDimension };
    (viewUnionMembers(union, ViewDimension) ?? []).forEach((name, index)=>{
        desc[name] = port.u32(address + 8 + index * 4);
    });
    return desc;
}

/**
 * A view description into guest memory: the head, its dimension's members in
 * their places, and zeros in the rest of the union, the whole structure and
 * not a byte past it.
 *
 * @param {Port} port
 * @param {number} address
 * @param {ViewUnion} union
 * @param {Record<string, number>} desc
 */
export function writeViewDesc(port, address, union, desc){
    const words = new Uint32Array(union.size / 4);
    words[0] = desc.Format;
    words[1] = desc.ViewDimension;
    (viewUnionMembers(union, desc.ViewDimension) ?? []).forEach((name, index)=>{
        words[2 + index] = desc[name] ?? 0;
    });
    words.forEach((word, index)=>port.set32(address + index * 4, word));
}
