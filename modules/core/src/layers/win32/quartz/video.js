/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { describe } from '../common/com-interface.js';
import { VIDEOINFOHEADER as V } from '../common/media-type.js';
import { BITMAPINFOHEADER as B } from '../gdi32/structs.js';
import { imageSize } from '../mfplat/formats.js';
import { dispatch } from './automation.js';
import { colorAt, rgbLayout } from './colorspace.js';
import { KINDS } from './yuv.js';
import { IBASIC_VIDEO2_SLOTS, IID_IBASIC_VIDEO, IID_IBASIC_VIDEO2 } from './interfaces.js';

const S_OK = 0;
const S_FALSE = 1;
const E_POINTER = 0x80004003;
const E_INVALIDARG = 0x80070057;
const E_OUTOFMEMORY = 0x8007000e;
const E_UNEXPECTED = 0x8000ffff;
const VFW_E_NOT_CONNECTED = 0x80040209;
const VFW_E_NO_PALETTE_AVAILABLE = 0x80040220;
const VFW_E_NOT_PAUSED = 0x80040225;
const VFW_E_TYPE_NOT_ACCEPTED = 0x8004022a;

/** @typedef {ReturnType<typeof videoControls>} Video */
/** @typedef {import('./filter.js').FilterHost} FilterHost */

/** A zero width leaves a rectangle at its default, even as the stream changes size. */
export function videoControls(width = 0, height = 0){
    return { width, height, source: [0, 0, 0, 0], destination: [0, 0, 0, 0],
        clientWidth: 0, clientHeight: 0,
        seconds: 0, bitRate: 0, errorRate: 0, frame: 0, bytes: 0,
        yuv: /** @type {number | null} */ (null),
        rgb: /** @type {import('./colorspace.js').Layout | null} */ (null),
        header: /** @type {Uint8Array | null} */ (null) };
}

/** @param {Video} video @param {import('./filter.js').MediaType} type */
export function connectVideo(video, type){
    const header = type.format;
    if (header.length < V.SIZE)
    {
        return VFW_E_TYPE_NOT_ACCEPTED;
    }
    const view = new DataView(header.buffer, header.byteOffset, header.length);
    const layout = rgbLayout(type, true);
    const width = view.getInt32(V.bmiHeader + B.biWidth, true);
    const height = Math.abs(view.getInt32(V.bmiHeader + B.biHeight, true));
    // A splitter or a codec can deliver luma and colour differences with no converter between,
    // the subtype's first four bytes being the bitmap's compression.
    const yuv = view.getUint32(V.bmiHeader + B.biCompression, true)
        === parseInt(type.sub.slice(1, 9), 16) && !(width % 2 || height % 2)
        ? KINDS[type.sub] ?? null : null;
    const bytes = yuv !== null ? imageSize(type.sub, width, height)
        : layout && layout.stride * height;
    if (width <= 0 || !bytes || bytes > 0x7fffffff - header.length)
    {
        return VFW_E_TYPE_NOT_ACCEPTED;
    }
    video.width = width;
    video.clientWidth = video.clientHeight = 0;
    video.height = height;
    video.source[2] = video.destination[2] = 0;
    video.seconds = Number(view.getBigInt64(V.AvgTimePerFrame, true)) / 10000000;
    video.bitRate = view.getUint32(V.dwBitRate, true);
    video.errorRate = view.getUint32(V.dwBitErrorRate, true);
    video.rgb = layout;
    video.yuv = yuv;
    video.header = header;
    video.bytes = bytes;
    return S_OK;
}

/**
 * Receive lends the renderer its sample until playback resumes or a flush starts.
 * Only the caller's DIB needs a copy.
 * @param {FilterHost} host @param {Video} video @param {boolean} paused
 * @param {number} size @param {number} image
 */
export function currentImage(host, video, paused, size, image){
    if (!size)
    {
        return E_POINTER;
    }
    const { guest } = host;
    const { header, frame, bytes } = video;
    if (!header)
    {
        return VFW_E_NOT_CONNECTED;
    }
    const prefix = header.length - V.bmiHeader;
    const total = prefix + bytes;
    if (!image)
    {
        guest.set32(size, total);
        return S_OK;
    }
    if (!paused || !frame)
    {
        return paused ? E_UNEXPECTED : VFW_E_NOT_PAUSED;
    }
    if (guest.i32(size) < total)
    {
        return E_OUTOFMEMORY;
    }
    for (let i = 0; i < prefix; i++)
    {
        guest.set8(image + i, header[V.bmiHeader + i]);
    }
    guest.copy(image + prefix, frame, bytes);
    guest.set32(size, total);
    return S_OK;
}

/**
 * A source rectangle lies within the bitmap. The destination can be anywhere
 * on the window, including partly outside it.
 * @param {Video} v @param {number[]} rect
 * @param {number} left @param {number} top @param {number} width @param {number} height
 */
function place(v, rect, left, top, width, height){
    if (width <= 0 || height <= 0 || (rect === v.source && (left < 0 || top < 0
        || left + width > v.width || top + height > v.height)))
    {
        return E_INVALIDARG;
    }
    rect[0] = left;
    rect[1] = top;
    rect[2] = width;
    rect[3] = height;
    return S_OK;
}

/** @param {Video} v @param {number[]} rect @param {number} index */
export const side = (v, rect, index)=>rect[2] ? rect[index] : index < 2 ? 0
    : rect === v.destination ? index === 2 ? v.clientWidth || v.width : v.clientHeight || v.height
        : index === 2 ? v.width : v.height;

/**
 * @template T
 * @param {import('../common/guest.js').Guest} guest
 * @param {FilterHost | undefined} host
 * @param {(state: T) => Video} of
 * @param {import('../common/com-interface.js').Method<T>} [image]
 */
export function basicVideo(guest, host, of, image){
    /** @param {number} out @param {number} value */
    const answer = (out, value)=>{
        if (!out)
        {
            return E_POINTER;
        }
        guest.set32(out, value);
        return S_OK;
    };
    /** @param {T} state @param {number[]} args */
    const size = (state, [x, y])=>{
        const v = of(state);
        if (!x || !y)
        {
            return E_POINTER;
        }
        if (!v.width)
        {
            return VFW_E_NOT_CONNECTED;
        }
        guest.set32(x, v.width);
        guest.set32(y, v.height);
        return S_OK;
    };
    /** @param {Video} v @param {number} out @param {number} value */
    const property = (v, out, value)=>out && !v.width ? VFW_E_NOT_CONNECTED : answer(out, value);

    /** @type {Record<string, import('../common/com-interface.js').Method<T>>} */
    const methods = {
        ...dispatch(host, IID_IBASIC_VIDEO),
        get_AvgTimePerFrame: (state, [out])=>{
            if (!out)
            {
                return E_POINTER;
            }
            if (!of(state).width)
            {
                return VFW_E_NOT_CONNECTED;
            }
            guest.setF64(out, of(state).seconds);
            return S_OK;
        },
        get_BitRate: (state, [out])=>property(of(state), out, of(state).bitRate),
        get_BitErrorRate: (state, [out])=>property(of(state), out, of(state).errorRate),
        get_VideoWidth: (state, [out])=>property(of(state), out, of(state).width),
        get_VideoHeight: (state, [out])=>property(of(state), out, of(state).height),
        GetVideoSize: size,
        GetVideoPaletteEntries: (state, [start, count, retrieved, entries])=>{
            if (!retrieved)
            {
                return E_POINTER;
            }
            const v = of(state);
            if (!v.width)
            {
                return VFW_E_NOT_CONNECTED;
            }
            const rgb = v.rgb;
            if (!rgb?.entries)
            {
                return VFW_E_NO_PALETTE_AVAILABLE;
            }
            if ((start | 0) < 0 || start >= rgb.entries || (count | 0) < 0)
            {
                return E_INVALIDARG;
            }
            const n = Math.min(count, rgb.entries - start);
            guest.set32(retrieved, n);
            if (!entries)
            {
                return S_OK;
            }
            for (let i = 0; i < n; i++)
            {
                // A PALETTEENTRY begins with red, a DIB's RGBQUAD with blue.
                const color = colorAt(rgb, start + i);
                guest.set32(entries + i * 4, color >>> 16 | (color & 0xff00) | (color & 255) << 16);
            }
            return S_OK;
        },
        GetPreferredAspectRatio: size,
    };
    if (image)
    {
        methods.GetCurrentImage = image;
    }
    for (const which of /** @type {const} */ (['source', 'destination']))
    {
        const name = which === 'source' ? 'Source' : 'Destination';
        methods['Set' + name + 'Position'] = (state, [l, t, w, h])=>{
            const v = of(state);
            return place(v, v[which], l | 0, t | 0, w | 0, h | 0);
        };
        methods['Get' + name + 'Position'] = (state, args)=>{
            if (!args[0] || !args[1] || !args[2] || !args[3])
            {
                return E_POINTER;
            }
            const v = of(state);
            for (let i = 0; i < 4; i++)
            {
                guest.set32(args[i], side(v, v[which], i));
            }
            return S_OK;
        };
        methods['SetDefault' + name + 'Position'] = state=>{
            of(state)[which][2] = 0;
            return S_OK;
        };
        methods['IsUsingDefault' + name] = state=>{
            const v = of(state);
            const rect = v[which];
            return !rect[2] || (rect === v.source && !rect[0] && !rect[1] && rect[2] === v.width
                && rect[3] === v.height) ? S_OK : S_FALSE;
        };
        ['Left', 'Top', 'Width', 'Height'].forEach((part, index)=>{
            methods['get_' + name + part] = (state, [out])=>{
                const v = of(state);
                return answer(out, side(v, v[which], index));
            };
            methods['put_' + name + part] = (state, [value])=>{
                const v = of(state);
                const r = v[which];
                return place(v, r, index === 0 ? value | 0 : side(v, r, 0),
                    index === 1 ? value | 0 : side(v, r, 1),
                    index === 2 ? value | 0 : side(v, r, 2),
                    index === 3 ? value | 0 : side(v, r, 3));
            };
        });
    }
    return { ...describe(IID_IBASIC_VIDEO2, IBASIC_VIDEO2_SLOTS, methods),
        also: [IID_IBASIC_VIDEO] };
}
