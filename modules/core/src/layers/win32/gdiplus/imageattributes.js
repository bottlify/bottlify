/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * GDI+'s image attributes: how an image's colours are adjusted as it is
 * drawn - a colour key, a remap table, a colour matrix, gamma, a threshold,
 * or nothing at all - each set for a kind of drawing (ColorAdjustType) or
 * for every kind at once (Default), and the wrap a drawn image's edge takes.
 * Drawing an image adjusts by the bitmap kind's settings, the default
 * kind's where the bitmap kind has none, in GDI+'s order: key, remap,
 * matrix, gamma, threshold.
 */

import { Status, fn } from './kit.js';
import { signed } from '../../../system/signature.js';

/** ColorAdjustType. */
const ColorAdjustTypeDefault = 0;
const ColorAdjustTypeBitmap = 1;
const ColorAdjustTypeCount = 5;
/** ColorMatrixFlags. */
const ColorMatrixFlagsSkipGrays = 1;
const ColorMatrixFlagsAltGray = 2;

/**
 * @typedef {Object} Adjustment
 * @property {boolean} noop
 * @property {{ color: number[], gray: number[] | null, flags: number } | null} matrix
 * @property {number | null} threshold @property {number | null} gamma
 * @property {[number, number] | null} key  low and high ARGB
 * @property {Map<number, number> | null} remap
 * @property {number | null} channel
 *
 * @typedef {{ kinds: Adjustment[], wrap: number, colour: number, clamp: boolean }} Attributes
 */

/** @returns {Adjustment} */
const none = ()=>({ noop: false, matrix: null, threshold: null, gamma: null, key: null,
    remap: null, channel: null });
/** @param {Adjustment} a */
const isSet = a=>a.noop || a.matrix !== null || a.threshold !== null || a.gamma !== null
    || a.key !== null || a.remap !== null || a.channel !== null;

/**
 * @param {number[]} m @param {number} column
 * @param {number} r @param {number} g @param {number} b @param {number} alpha
 */
function matrixChannel(m, column, r, g, b, alpha){
    const value = r * m[column] + g * m[5 + column] + b * m[10 + column]
        + alpha * m[15 + column] + m[20 + column];
    return Math.round(Math.max(0, Math.min(1, value)) * 255);
}

/**
 * Adjust the caller's reusable [b, g, r, a] pixel in place.
 *
 * @param {Adjustment} a @param {number[]} colour
 * @returns {number[]}
 */
function adjust(a, colour){
    if (a.noop)
    {
        return colour;
    }
    let b = colour[0];
    let g = colour[1];
    let r = colour[2];
    let alpha = colour[3];
    if (a.key)
    {
        const low = a.key[0];
        const high = a.key[1];
        if (r >= (low >>> 16 & 255) && r <= (high >>> 16 & 255)
            && g >= (low >>> 8 & 255) && g <= (high >>> 8 & 255)
            && b >= (low & 255) && b <= (high & 255))
        {
            return colour.fill(0);
        }
    }
    if (a.remap)
    {
        const mapped = a.remap.get((alpha << 24 | r << 16 | g << 8 | b) >>> 0);
        if (mapped !== undefined)
        {
            b = mapped & 255;
            g = mapped >>> 8 & 255;
            r = mapped >>> 16 & 255;
            alpha = mapped >>> 24;
        }
    }
    if (a.matrix)
    {
        const grey = r === g && g === b;
        const { color, gray, flags } = a.matrix;
        if (!(grey && flags === ColorMatrixFlagsSkipGrays))
        {
            const m = grey && flags === ColorMatrixFlagsAltGray && gray ? gray : color;
            const red = r / 255;
            const green = g / 255;
            const blue = b / 255;
            const opacity = alpha / 255;
            r = matrixChannel(m, 0, red, green, blue, opacity);
            g = matrixChannel(m, 1, red, green, blue, opacity);
            b = matrixChannel(m, 2, red, green, blue, opacity);
            alpha = matrixChannel(m, 3, red, green, blue, opacity);
        }
    }
    if (a.gamma !== null)
    {
        r = Math.round(255 * (r / 255) ** a.gamma);
        g = Math.round(255 * (g / 255) ** a.gamma);
        b = Math.round(255 * (b / 255) ** a.gamma);
    }
    if (a.threshold !== null)
    {
        const t = a.threshold * 255;
        r = r > t ? 255 : 0;
        g = g > t ? 255 : 0;
        b = b > t ? 255 : 0;
    }
    colour[0] = b;
    colour[1] = g;
    colour[2] = r;
    colour[3] = alpha;
    return colour;
}

/** @param {import('./kit.js').Kit} kit */
export function createImageAttributesFunctions(kit){
    const { guest } = kit;
    const { Ok, InvalidParameter } = Status;
    /** @param {number} at @returns {Attributes | undefined} */
    const get = at=>kit.get(at, 'attributes');
    /**
     * A setter for one kind of adjustment: `type` checked, `enable` false
     * clears what `clear` names.
     *
     * @param {number} argBytes
     * @param {(a: Adjustment, args: number[]) => number} set
     * @param {(a: Adjustment) => void} clear
     */
    const setting = (argBytes, set, clear)=>fn(argBytes, ([at, type, enable, ...rest])=>{
        const attributes = get(at);
        if (!attributes || (type >>> 0) >= ColorAdjustTypeCount)
        {
            return InvalidParameter;
        }
        const a = attributes.kinds[type >>> 0];
        if (enable === 0)
        {
            clear(a);
            return Ok;
        }
        return set(a, rest);
    });

    const functions = {
        /** Status GdipCreateImageAttributes(GpImageAttributes **attributes) */
        GdipCreateImageAttributes: signed(
            'Status GdipCreateImageAttributes(GpImageAttributes **attributes)',
            fn(4, ([out])=>{
                if (!out)
                {
                    return InvalidParameter;
                }
                kit.add('attributes', /** @type {Attributes} */ ({ kinds: Array.from(
                    { length: ColorAdjustTypeCount }, none), wrap: 4, colour: 0, clamp: false }),
                out);
                return Ok;
            })),
        /**
         * Status GdipCloneImageAttributes(GpImageAttributes *attributes, GpImageAttributes **clone)
         */
        GdipCloneImageAttributes: signed(
            'Status GdipCloneImageAttributes(GpImageAttributes *attributes, '
                + 'GpImageAttributes **clone)',
            fn(8, ([at, out])=>{
                const attributes = get(at);
                if (!attributes || !out)
                {
                    return InvalidParameter;
                }
                // Like the matrices, a remap table is replaced wholesale.
                kit.add('attributes', { ...attributes, kinds: attributes.kinds.map(a=>({ ...a })) },
                    out);
                return Ok;
            })),
        /** Status GdipDisposeImageAttributes(GpImageAttributes *attributes) */
        GdipDisposeImageAttributes: signed(
            'Status GdipDisposeImageAttributes(GpImageAttributes *attributes)',
            fn(4, ([at])=>(kit.remove(at, 'attributes') ? Ok
                : InvalidParameter))),
        /**
         * Status GdipSetImageAttributesColorMatrix(GpImageAttributes *attributes,
         *   ColorAdjustType type, BOOL enable, const ColorMatrix *color,
         *   const ColorMatrix *gray, ColorMatrixFlags flags)
         */
        GdipSetImageAttributesColorMatrix: signed(
            'Status GdipSetImageAttributesColorMatrix(GpImageAttributes *attributes, '
                + 'ColorAdjustType type, BOOL enable, const ColorMatrix *color, '
                + 'const ColorMatrix *gray, ColorMatrixFlags flags)',
            setting(24, (a, [color, gray, flags])=>{
                if (!color || (flags >>> 0) > ColorMatrixFlagsAltGray
                || ((flags >>> 0) === ColorMatrixFlagsAltGray && !gray))
                {
                    return InvalidParameter;
                }
                a.matrix = { color: kit.f32s(color, 25), gray: !gray ? null
                    : kit.f32s(gray, 25), flags: flags >>> 0 };
                return Ok;
            }, a=>{
                a.matrix = null;
            })),
        /**
         * Status GdipSetImageAttributesThreshold(GpImageAttributes *, ColorAdjustType,
         *     ColorAdjustTyp BOOL, ColorAdjustTyp REAL)
         */
        GdipSetImageAttributesThreshold: signed(
            'Status GdipSetImageAttributesThreshold(GpImageAttributes *, '
                + 'ColorAdjustType, ColorAdjustTyp BOOL, ColorAdjustTyp REAL)',
            setting(16, (a, [threshold])=>{
                a.threshold = kit.real(threshold);
                return Ok;
            }, a=>{
                a.threshold = null;
            })),
        /**
         * Status GdipSetImageAttributesGamma(GpImageAttributes *, ColorAdjustType,
         *     ColorAdjustTyp BOOL, ColorAdjustTyp REAL)
         */
        GdipSetImageAttributesGamma: signed(
            'Status GdipSetImageAttributesGamma(GpImageAttributes *, '
                + 'ColorAdjustType, ColorAdjustTyp BOOL, ColorAdjustTyp REAL)',
            setting(16, (a, [gamma])=>{
                const value = kit.real(gamma);
                if (!(value > 0))
                {
                    return InvalidParameter;
                }
                a.gamma = value;
                return Ok;
            }, a=>{
                a.gamma = null;
            })),
        /** Status GdipSetImageAttributesNoOp(GpImageAttributes *, ColorAdjustType, BOOL enable) */
        GdipSetImageAttributesNoOp: signed(
            'Status GdipSetImageAttributesNoOp(GpImageAttributes *, '
                + 'ColorAdjustType, BOOL enable)',
            setting(12, a=>{
                a.noop = true;
                return Ok;
            }, a=>{
                a.noop = false;
            })),
        /**
         * Status GdipSetImageAttributesColorKeys(GpImageAttributes *, ColorAdjustType, BOOL,
         *   ARGB low, ARGB high)
         */
        GdipSetImageAttributesColorKeys: signed(
            'Status GdipSetImageAttributesColorKeys(GpImageAttributes *, '
                + 'ColorAdjustType, BOOL, ARGB low, ARGB high)',
            setting(20, (a, [low, high])=>{
                a.key = [low >>> 0, high >>> 0];
                return Ok;
            }, a=>{
                a.key = null;
            })),
        /**
         * Status GdipSetImageAttributesOutputChannel(GpImageAttributes *, ColorAdjustType,
         *   BOOL, ColorChannelFlags)
         */
        GdipSetImageAttributesOutputChannel: signed(
            'Status GdipSetImageAttributesOutputChannel(GpImageAttributes *, '
                + 'ColorAdjustType, BOOL, ColorChannelFlags)',
            setting(16, (a, [channel])=>{
                if ((channel >>> 0) > 3)
                {
                    return InvalidParameter;
                }
                a.channel = channel >>> 0;
                return Ok;
            }, a=>{
                a.channel = null;
            })),
        /**
         * Status GdipSetImageAttributesOutputChannelColorProfile(GpImageAttributes *,
         *   ColorAdjustType, BOOL, const WCHAR *profile): a CMYK profile is not applied.
         */
        GdipSetImageAttributesOutputChannelColorProfile: signed(
            'Status GdipSetImageAttributesOutputChannelColorProfile(GpImageAttributes *, '
                + 'ColorAdjustType, BOOL, const WCHAR *profile)',
            setting(16, ()=>Ok, ()=>{})),
        /**
         * Status GdipSetImageAttributesRemapTable(GpImageAttributes *, ColorAdjustType, BOOL,
         *   UINT size, const ColorMap *map)
         */
        GdipSetImageAttributesRemapTable: signed(
            'Status GdipSetImageAttributesRemapTable(GpImageAttributes *, '
                + 'ColorAdjustType, BOOL, UINT size, const ColorMap *map)',
            setting(20, (a, [size, map])=>{
                if (!map || !size)
                {
                    return InvalidParameter;
                }
                const remap = new Map();
                for (let i = 0; i < (size >>> 0); i++)
                {
                    const at = map + i * 8;
                    remap.set(guest.u32(at), guest.u32(at + 4));
                }
                a.remap = remap;
                return Ok;
            }, a=>{
                a.remap = null;
            })),
        /**
         * Status GdipSetImageAttributesWrapMode(GpImageAttributes *attributes, WrapMode wrap,
         *   ARGB colour, BOOL clamp)
         */
        GdipSetImageAttributesWrapMode: signed(
            'Status GdipSetImageAttributesWrapMode(GpImageAttributes *attributes, '
                + 'WrapMode wrap, ARGB colour, BOOL clamp)',
            fn(16, ([at, wrap, colour, clamp])=>{
                const attributes = get(at);
                if (!attributes || (wrap >>> 0) > 4)
                {
                    return InvalidParameter;
                }
                attributes.wrap = wrap >>> 0;
                attributes.colour = colour >>> 0;
                attributes.clamp = clamp !== 0;
                return Ok;
            })),
        /** Status GdipSetImageAttributesCachedBackground(GpImageAttributes *, BOOL enable) */
        GdipSetImageAttributesCachedBackground: signed(
            'Status GdipSetImageAttributesCachedBackground(GpImageAttributes *, '
                + 'BOOL enable)',
            fn(8, ([at])=>(get(at) ? Ok : InvalidParameter))),
        /** Status GdipSetImageAttributesToIdentity(GpImageAttributes *, ColorAdjustType type) */
        GdipSetImageAttributesToIdentity: signed(
            'Status GdipSetImageAttributesToIdentity(GpImageAttributes *, '
                + 'ColorAdjustType type)',
            fn(8, ([at, type])=>{
                const attributes = get(at);
                if (!attributes || (type >>> 0) >= ColorAdjustTypeCount)
                {
                    return InvalidParameter;
                }
                attributes.kinds[type >>> 0] = none();
                return Ok;
            })),
        /** Status GdipResetImageAttributes(GpImageAttributes *, ColorAdjustType type) */
        GdipResetImageAttributes: signed(
            'Status GdipResetImageAttributes(GpImageAttributes *, '
                + 'ColorAdjustType type)',
            fn(8, ([at, type])=>{
                const attributes = get(at);
                if (!attributes || (type >>> 0) >= ColorAdjustTypeCount)
                {
                    return InvalidParameter;
                }
                attributes.kinds[type >>> 0] = none();
                return Ok;
            })),
        /**
         * Status GdipGetImageAttributesAdjustedPalette(GpImageAttributes *attributes,
         *   ColorPalette *palette, ColorAdjustType type)
         *
         * The palette's colours through one kind's adjustment, in place.
         */
        GdipGetImageAttributesAdjustedPalette: signed(
            'Status GdipGetImageAttributesAdjustedPalette(GpImageAttributes *attributes, '
                + 'ColorPalette *palette, ColorAdjustType type)',
            fn(12, ([at, palette, type])=>{
                const attributes = get(at);
                if (!attributes || !palette || (type >>> 0) >= ColorAdjustTypeCount
                || (type >>> 0) === ColorAdjustTypeDefault)
                {
                    return InvalidParameter;
                }
                const count = guest.u32(palette + 4);
                if (count === 0)
                {
                    return InvalidParameter;
                }
                const a = attributes.kinds[type >>> 0];
                const colour = [0, 0, 0, 0];
                for (let i = 0; i < count; i++)
                {
                    const entry = palette + 8 + i * 4;
                    const c = guest.u32(entry);
                    colour[0] = c & 255;
                    colour[1] = c >>> 8 & 255;
                    colour[2] = c >>> 16 & 255;
                    colour[3] = c >>> 24;
                    adjust(a, colour);
                    guest.set32(entry, colour[3] << 24 | colour[2] << 16
                        | colour[1] << 8 | colour[0]);
                }
                return Ok;
            })),
    };
    return {
        functions,
        /**
         * How drawing an image adjusts its colours by these attributes: the
         * bitmap kind's settings, else the default kind's; null for none.
         *
         * @param {number} at
         */
        forImages: at=>{
            const attributes = get(at);
            if (!attributes)
            {
                return null;
            }
            const own = attributes.kinds[ColorAdjustTypeBitmap];
            const a = isSet(own) ? own : attributes.kinds[ColorAdjustTypeDefault];
            return isSet(a) ? (/** @type {number[]} */ colour)=>adjust(a, colour) : null;
        },
    };
}
