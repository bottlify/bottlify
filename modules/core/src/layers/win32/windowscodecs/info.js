/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { writeRecords } from '../../../system/records.js';
/**
 * WIC's component information: what CreateComponentInfo and the component
 * enumerator hand out about the decoders, encoders, the format converter and
 * the pixel formats - each as the interface its kind has
 * (IWICBitmapDecoderInfo, IWICBitmapEncoderInfo, IWICFormatConverterInfo,
 * IWICPixelFormatInfo2). An encoder's info is given for each Windows has; its
 * CreateInstance is refused for a container not written here.
 */

import { createComObject } from '../ole32/objects.js';
import { publishEnumerator } from '../ole32/enumerator.js';
import { writtenFormats } from './encoders.js';
import { CONTAINERS, WINCODEC } from './frames.js';
import { FORMATS, formatOf } from './formats.js';
import { GUID, INTERFACES } from './layout.js';
import { E_INVALIDARG, S_OK } from './kit.js';
import { guestBytesEqual } from '../../../system/port.js';
import { wholeAddress } from '../common/pointers.js';

/** WICComponentType. */
const TYPE = Object.freeze({ DECODER: 1, ENCODER: 2, CONVERTER: 4, PIXEL_FORMAT: 0x20 });

const IID_IENUMUNKNOWN = '{00000100-0000-0000-C000-000000000046}';
const IID_IUNKNOWN = '{00000000-0000-0000-C000-000000000046}';
const CLSID_COMPONENT_ENUMERATOR = '{B7A73A04-9D07-4E54-8C4C-C3B8E1A6E90A}';

/** The pixel formats each decoder hands frames out in (frames.js). */
const DECODED = Object.freeze({
    Bmp: ['1bppIndexed', '2bppIndexed', '4bppIndexed', '8bppIndexed', '16bppBGR555',
        '16bppBGR565', '24bppBGR', '32bppBGR', '32bppBGRA'],
    Png: ['BlackWhite', '2bppGray', '4bppGray', '8bppGray', '16bppGray', '1bppIndexed',
        '2bppIndexed', '4bppIndexed', '8bppIndexed', '24bppBGR', '48bppRGB', '32bppBGRA',
        '64bppRGBA'],
    Ico: ['32bppBGRA'],
    Jpeg: ['8bppGray', '24bppBGR', '32bppCMYK'],
    Gif: ['8bppIndexed'],
    Tiff: ['32bppBGRA'],
    Dds: ['32bppBGRA'],
    Wmp: ['32bppBGRA'],
});

/** @param {string} name */
const formatGuid = name=>/** @type {Record<string, string>} */ (GUID)[`PixelFormat${name}`];

/**
 * @typedef {Object} Component
 * @property {number} type
 * @property {string} clsid
 * @property {string} friendly
 * @property {string} iface  the interface its info answers to
 * @property {import('./frames.js').Container} [container]
 * @property {import('./formats.js').PixelFormat} [format]
 * @property {string[]} formats  GUIDs of the pixel formats it handles
 */

/** @type {Component[]} */
const COMPONENTS = [
    ...CONTAINERS.map(c=>({ type: TYPE.DECODER, clsid: c.decoder, friendly: c.friendly,
        iface: 'IWICBitmapDecoderInfo', container: c,
        formats: (/** @type {Record<string, string[]>} */ (DECODED)[c.name] ?? []).map(formatGuid) })),
    ...CONTAINERS.filter(c=>c.encoder).map(c=>({ type: TYPE.ENCODER, clsid: c.encoder,
        friendly: c.friendly.replace('Decoder', 'Encoder'), iface: 'IWICBitmapEncoderInfo',
        container: c, formats: writtenFormats(c.name) })),
    { type: TYPE.CONVERTER, clsid: GUID.CLSID_DefaultFormatConverter,
        friendly: 'Default Format Converter', iface: 'IWICFormatConverterInfo',
        formats: FORMATS.filter(f=>f.codec).map(f=>f.guid) },
    ...FORMATS.map(f=>({ type: TYPE.PIXEL_FORMAT, clsid: f.guid, friendly: f.name,
        iface: 'IWICPixelFormatInfo2', format: f, formats: [] })),
];

/** @type {Record<string, number[]>} */
const PACKED = {
    '16bppBGR555': [5, 5, 5],
    '16bppBGR565': [5, 6, 5],
    '16bppBGRA5551': [5, 5, 5, 1],
    '32bppBGR101010': [10, 10, 10],
};

/**
 * Packed channels have individual widths. A three-channel RGB format
 * padded to a power of two has a fourth, unused channel.
 *
 * @param {import('./formats.js').PixelFormat} f @param {number} channel
 * @param {Uint8Array} bytes
 */
function channelMask(f, channel, bytes){
    const packed = PACKED[f.name];
    const padded = f.channels === 3 && f.bpp % 3 !== 0;
    const width = f.bpp / (padded ? 4 : f.channels);
    let start = 0;
    for (let i = 0; i < channel; i++)
    {
        start += packed?.[i] ?? width;
    }
    const length = packed?.[channel] ?? width;
    bytes.fill(0);
    for (let bit = start; bit < start + length; bit++)
    {
        bytes[bit >> 3] |= 1 << (bit & 7);
    }
}

/**
 * @param {import('./kit.js').Kit} kit @param {import('./kit.js').CodecsHost} host
 * @param {{ decoder: (container: import('./frames.js').Container) =>
 *     import('../ole32/objects.js').ComObject,
 *     encoder: (container: import('./frames.js').Container) =>
 *         import('../ole32/objects.js').ComObject | null,
 *     converter: () => import('../ole32/objects.js').ComObject }} makers
 */
export function createInfos(kit, host, makers){
    const { make, hand, giveString, diverge } = kit;
    const { guest } = host;

    /** @param {boolean} value @returns {import('./kit.js').Method} */
    const flag = value=>(object, [out])=>{
        if (out === 0)
        {
            return E_INVALIDARG;
        }
        guest.set32(out, value ? 1 : 0);
        return S_OK;
    };
    /** @param {string} value @returns {import('./kit.js').Method} */
    const text = value=>(object, [cch, buffer, actual])=>giveString(value, cch, buffer, actual);
    /** @param {string} value @returns {import('./kit.js').Method} */
    const guidOut = value=>(object, [out])=>{
        if (out === 0)
        {
            return E_INVALIDARG;
        }
        guest.setGuid(out, value);
        return S_OK;
    };

    /** @param {Component} c @returns {import('../ole32/objects.js').ComObject} */
    const infoOf = c=>{
        /** @type {Record<string, import('./kit.js').Method>} */
        const impl = {
            GetComponentType: (object, [out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                guest.set32(out, c.type);
                return S_OK;
            },
            GetCLSID: guidOut(c.clsid),
            GetSigningStatus: (object, [out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                guest.set32(out, 1);
                return S_OK;
            },
            GetAuthor: text('Microsoft'),
            GetVendorGUID: guidOut(GUID.VendorMicrosoft),
            GetVersion: text('1.0.0.0'),
            GetSpecVersion: text('1.0.0.0'),
            GetFriendlyName: text(c.friendly),
            GetPixelFormats: (object, [count, formats, actual])=>{
                if (actual === 0)
                {
                    return E_INVALIDARG;
                }
                // With a buffer, the count is what was put in it.
                const given = formats ? Math.min(count >>> 0, c.formats.length)
                    : c.formats.length;
                if (formats)
                {
                    for (let i = 0; i < given; i++)
                    {
                        guest.setGuid(formats + i * 16, c.formats[i]);
                    }
                }
                guest.set32(actual, given);
                return S_OK;
            },
        };
        const container = c.container;
        if (container)
        {
            const decoder = c.type === TYPE.DECODER;
            /** @type {Record<string, import('./kit.js').Method>} */
            const codec = {
                GetContainerFormat: guidOut(container.guid),
                GetColorManagementVersion: text('1.0.0.0'),
                GetDeviceManufacturer: text(''),
                GetDeviceModels: text(''),
                GetMimeTypes: text(container.mime),
                GetFileExtensions: text(container.extensions),
                DoesSupportAnimation: flag(container.animation),
                DoesSupportChromakey: flag(container.name === 'Gif'),
                DoesSupportLossless: flag(container.lossless),
                DoesSupportMultiframe: flag(container.multiframe),
                MatchesMimeType: (object, [mime, out])=>{
                    if (mime === 0 || out === 0)
                    {
                        return E_INVALIDARG;
                    }
                    const asked = guest.wstr(mime, 256 * 2).toLowerCase();
                    guest.set32(out, container.mime.split(',').includes(asked) ? 1 : 0);
                    return S_OK;
                },
                CreateInstance: (object, [out])=>{
                    if (out === 0)
                    {
                        return E_INVALIDARG;
                    }
                    const made = !decoder ? makers.encoder(container)
                        : container.decode ? makers.decoder(container) : null;
                    if (!made)
                    {
                        guest.setPtr(out, 0);
                        diverge(`${c.friendly}::CreateInstance`, 'not provided');
                        return WINCODEC.COMPONENTNOTFOUND;
                    }
                    return hand(made, decoder ? 'IWICBitmapDecoder' : 'IWICBitmapEncoder', out);
                },
            };
            Object.assign(impl, codec);
            if (decoder)
            {
                /** @type {Record<string, import('./kit.js').Method>} */
                const matching = {
                    GetPatterns: (object, [size, patterns, count, actual])=>{
                        if (count === 0 || actual === 0)
                        {
                            return E_INVALIDARG;
                        }
                        const list = container.patterns;
                        // WICBitmapPattern aligns the two pointers and the next record.
                        const pointer = guest.pointerSize;
                        const first = pointer === 8 ? 16 : 12;
                        const record = pointer === 8 ? 40 : 24;
                        const total = list.length * record
                            + list.reduce((sum, p)=>sum + p.length * 2, 0);
                        guest.set32(count, list.length);
                        guest.set32(actual, total);
                        if (patterns === 0)
                        {
                            return S_OK;
                        }
                        if (size < total)
                        {
                            return WINCODEC.INSUFFICIENTBUFFER;
                        }
                        let bytesAt = patterns + list.length * record;
                        let at = patterns;
                        for (const p of list)
                        {
                            guest.fill(at, 0, record);
                            guest.set32(at + 8, p.length);
                            guest.setPtr(at + first, bytesAt);
                            guest.setPtr(at + first + pointer, bytesAt + p.length);
                            for (let i = 0; i < p.length; i++)
                            {
                                guest.set8(bytesAt + i, p[i]);
                            }
                            guest.fill(bytesAt + p.length, 0xff, p.length);
                            at += record;
                            bytesAt += p.length * 2;
                        }
                        return S_OK;
                    },
                    MatchesPattern: async(object, [stream, out])=>{
                        if (stream === 0 || out === 0)
                        {
                            return E_INVALIDARG;
                        }
                        const caller = host.currentThread();
                        await kit.method(caller, stream, 5, [0, 0, 0, 0]);
                        const at = wholeAddress(host.heap.allocate(16));
                        try
                        {
                            await kit.method(caller, stream, 3, [at, 8, at + 8]);
                            const length = Math.min(8, guest.u32(at + 8));
                            const matches = container.patterns.some(p=>p.length <= length
                                && guestBytesEqual(guest.foldBytes, at, p));
                            guest.set32(out, matches ? 1 : 0);
                        }
                        finally
                        {
                            host.heap.free(at);
                        }
                        return S_OK;
                    },
                };
                Object.assign(impl, matching);
            }
        }
        if (c.type === TYPE.CONVERTER)
        {
            impl.CreateInstance = (object, [out])=>(out === 0 ? E_INVALIDARG
                : hand(makers.converter(), 'IWICFormatConverter', out));
        }
        const f = c.format;
        if (f)
        {
            /** @type {Record<string, import('./kit.js').Method>} */
            const pixel = {
                GetFormatGUID: guidOut(f.guid),
                GetBitsPerPixel: (object, [out])=>{
                    if (out === 0)
                    {
                        return E_INVALIDARG;
                    }
                    guest.set32(out, f.bpp);
                    return S_OK;
                },
                GetChannelCount: (object, [out])=>{
                    if (out === 0)
                    {
                        return E_INVALIDARG;
                    }
                    guest.set32(out, f.channels);
                    return S_OK;
                },
                GetChannelMask: (object, [channel, size, buffer, actual])=>{
                    const length = Math.ceil(f.bpp / 8);
                    if ((channel >>> 0) >= f.channels || actual === 0)
                    {
                        return E_INVALIDARG;
                    }
                    guest.set32(actual, length);
                    if (buffer !== 0)
                    {
                        if (size < length)
                        {
                            return E_INVALIDARG;
                        }
                        writeRecords(guest, buffer, length,
                            mask=>channelMask(f, channel, mask), length);
                    }
                    return S_OK;
                },
                SupportsTransparency: flag(f.alpha || f.indexed),
                GetNumericRepresentation: (object, [out])=>{
                    if (out === 0)
                    {
                        return E_INVALIDARG;
                    }
                    // WICPixelFormatNumericRepresentation: indexed 1, unsigned
                    // integer 2, fixed 4, float 5.
                    guest.set32(out, f.indexed ? 1 : f.name.includes('FixedPoint') ? 4
                        : f.linear ? 5 : 2);
                    return S_OK;
                },
            };
            Object.assign(impl, pixel);
        }
        return make(c.clsid, [c.iface], impl, { component: c });
    };

    /** @param {string} clsid */
    const find = clsid=>COMPONENTS.find(c=>c.clsid === clsid)
        ?? (formatOf(clsid) ? COMPONENTS.find(c=>c.format?.guid === clsid) ?? null : null);

    return {
        /** The info of a component, or null for one this build does not know. @param {string} clsid */
        make: clsid=>{
            const c = find(clsid);
            return c ? infoOf(c) : null;
        },
        /**
         * An IEnumUnknown over the infos of the kinds `types` names.
         *
         * @param {number} types @param {number} out
         */
        enumerate: (types, out)=>publishEnumerator({
            guest: host.guest,
            makeObject: (clsid, definition)=>createComObject(clsid, definition),
            publish: (object, iid)=>host.vtables.publish(object, iid),
            callerThread: host.currentThread,
        }, { clsid: CLSID_COMPONENT_ENUMERATOR, iid: IID_IENUMUNKNOWN,
            size: host.guest.pointerSize }, {
            items: COMPONENTS.filter(c=>(c.type & types) !== 0),
            write: (at, c)=>{
                const pointer = host.vtables.publish(infoOf(c), IID_IUNKNOWN);
                guest.setPtr(at, pointer);
                return pointer !== 0;
            },
        }, out),
    };
}

export { INTERFACES };
