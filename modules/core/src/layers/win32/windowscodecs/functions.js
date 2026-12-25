/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * windowscodecs.dll: the Windows Imaging Component's exports and COM classes.
 * WICCreateImagingFactory_Proxy and CoCreateInstance of CLSID_WICImagingFactory
 * give the factory (objects.js); WICConvertBitmapSource and
 * WICCreateBitmapFromSection(Ex) are its helpers; every `<Interface>_<Method>_Proxy`
 * export calls that method of the object it is handed - the call .NET's
 * PresentationCore makes for every WIC method - straight into our object when
 * it is ours, through its vtable when the program implemented it.
 */

import { alphaPresent } from './formats.js';
import { createCodecs } from './objects.js';
import { E_OUTOFMEMORY, flatten } from './kit.js';
import { CodecError } from './frames.js';
import { INTERFACES } from './layout.js';
import { BITMAPINFOHEADER as B, BITMAP_LAYOUT } from '../gdi32/structs.js';
import { ICONINFO } from '../user32/structs.js';
import { wholeAddress } from '../common/pointers.js';
import { partsOf } from '../../../system/signature.js';

const E_NOTIMPL = 0x80004001 | 0;
const S_FALSE = 1;

/**
 * The proxy exports windowscodecs.dll has, by interface and method; the
 * export is `${interface}_${method}_Proxy` (GetDataPointer's is
 * `IWICBitmapLock_GetDataPointer_STA_Proxy`).
 */
const PROXIES = Object.freeze({
    IWICBitmapClipper: ['Initialize'],
    IWICBitmapCodecInfo: ['DoesSupportAnimation', 'DoesSupportLossless', 'DoesSupportMultiframe',
        'GetContainerFormat', 'GetDeviceManufacturer', 'GetDeviceModels', 'GetFileExtensions',
        'GetMimeTypes'],
    IWICBitmapDecoder: ['CopyPalette', 'GetColorContexts', 'GetDecoderInfo', 'GetFrameCount',
        'GetFrame', 'GetMetadataQueryReader', 'GetPreview', 'GetThumbnail'],
    IWICBitmapEncoder: ['Commit', 'CreateNewFrame', 'GetEncoderInfo', 'GetMetadataQueryWriter',
        'Initialize', 'SetPalette', 'SetThumbnail'],
    IWICBitmapFlipRotator: ['Initialize'],
    IWICBitmapFrameDecode: ['GetColorContexts', 'GetMetadataQueryReader', 'GetThumbnail'],
    IWICBitmapFrameEncode: ['Commit', 'GetMetadataQueryWriter', 'Initialize', 'SetColorContexts',
        'SetResolution', 'SetSize', 'SetThumbnail', 'WriteSource'],
    IWICBitmapLock: ['GetDataPointer', 'GetStride'],
    IWICBitmapScaler: ['Initialize'],
    IWICBitmapSource: ['CopyPalette', 'CopyPixels', 'GetPixelFormat', 'GetResolution', 'GetSize'],
    IWICBitmap: ['Lock', 'SetPalette', 'SetResolution'],
    IWICColorContext: ['InitializeFromMemory'],
    IWICComponentFactory: ['CreateMetadataWriterFromReader', 'CreateQueryWriterFromBlockWriter'],
    IWICComponentInfo: ['GetAuthor', 'GetCLSID', 'GetFriendlyName', 'GetSpecVersion', 'GetVersion'],
    IWICFormatConverter: ['Initialize'],
    IWICImagingFactory: ['CreateBitmapClipper', 'CreateBitmapFlipRotator',
        'CreateBitmapFromHBITMAP', 'CreateBitmapFromHICON', 'CreateBitmapFromMemory',
        'CreateBitmapFromSource', 'CreateBitmapScaler', 'CreateBitmap', 'CreateComponentInfo',
        'CreateDecoderFromFileHandle', 'CreateDecoderFromFilename', 'CreateDecoderFromStream',
        'CreateEncoder', 'CreateFastMetadataEncoderFromDecoder',
        'CreateFastMetadataEncoderFromFrameDecode', 'CreateFormatConverter', 'CreatePalette',
        'CreateQueryWriterFromReader', 'CreateQueryWriter', 'CreateStream'],
    IWICMetadataQueryReader: ['GetContainerFormat', 'GetEnumerator', 'GetLocation',
        'GetMetadataByName'],
    IWICPalette: ['GetColorCount', 'GetColors', 'GetType', 'HasAlpha', 'InitializeCustom',
        'InitializeFromBitmap', 'InitializeFromPalette', 'InitializePredefined'],
    IWICPixelFormatInfo: ['GetBitsPerPixel', 'GetChannelCount', 'GetChannelMask'],
    IWICStream: ['InitializeFromIStream', 'InitializeFromMemory'],
});

/**
 * Proxies of interfaces wincodecsdk.h declares and this build makes no object
 * of: the program's own objects, reached by slot (IUnknown's three first).
 *
 * @type {Readonly<Record<string, [slot: number, sig: string][]>>}
 */
const FOREIGN = Object.freeze({
    IWICFastMetadataEncoder: [[3, 'HRESULT Commit(void)'],
        [4, 'HRESULT GetMetadataQueryWriter(IWICMetadataQueryWriter **ppIMetadataQueryWriter)']],
    IWICMetadataBlockReader: [[4, 'HRESULT GetCount(UINT *pcCount)'],
        [5, 'HRESULT GetReaderByIndex(UINT nIndex, IWICMetadataReader **ppIMetadataReader)']],
    IWICMetadataQueryWriter: [
        [7, 'HRESULT SetMetadataByName(LPCWSTR wzName, const PROPVARIANT *pvarValue)'],
        [8, 'HRESULT RemoveMetadataByName(LPCWSTR wzName)']],
    IPropertyBag2: [
        [4, 'HRESULT Write(ULONG cProperties, PROPBAG2 *pPropBag, VARIANT *pvarValue)']],
});

/**
 * A proxy export's signature: the method's, the object it is called on first.
 *
 * @param {string} iface @param {string} sig
 */
const proxySig = (iface, sig)=>{
    const { result, name, params } = partsOf(sig);
    const exported = name === 'GetDataPointer' ? 'GetDataPointer_STA' : name;
    return `${result} ${iface}_${exported}_Proxy(${iface} *THIS_PTR${
        params === 'void' ? '' : `, ${params}`})`;
};

/**
 * @typedef {Object} ExportHost
 * @property {(name: string) => { handler: (args: number[]) => any } | undefined} gdi32
 * @property {(name: string) => { handler: (args: number[]) => any } | undefined} user32
 */

/**
 * An HBITMAP's and an HICON's pixels through gdi32's and user32's own calls:
 * GetObject for the size, GetDIBits into a top-down 32-bit DIB, GetIconInfo
 * for an icon's colour and mask bitmaps.
 *
 * @param {import('./kit.js').CodecsHost} host @param {ExportHost} system
 */
export function gdiPixels(host, system){
    /** @param {'gdi32' | 'user32'} library @param {string} name @param {number[]} args */
    const call = (library, name, args)=>{
        const fn = system[library](name);
        return fn ? fn.handler(args) | 0 : 0;
    };
    const { guest } = host;
    const M = BITMAP_LAYOUT.at(guest.pointerSize);
    const I = ICONINFO.at(guest.pointerSize);

    /** @param {number} size */
    const allocate = size=>{
        const at = size > 0xffffffff ? 0 : wholeAddress(host.heap.allocate(size));
        if (!at)
        {
            throw new CodecError(E_OUTOFMEMORY, 'no room for GDI image data');
        }
        return at;
    };

    /** @param {number} handle */
    const bitmapOf = handle=>{
        // The BITMAP GetObjectW fills, then the BITMAPINFOHEADER GetDIBits reads.
        const at = allocate(M.SIZE + B.SIZE);
        try
        {
            guest.fill(at, 0, M.SIZE + B.SIZE);
            if (call('gdi32', 'GetObjectW', [handle, M.SIZE, at]) === 0)
            {
                return null;
            }
            const width = guest.i32(at + M.bmWidth);
            const height = Math.abs(guest.i32(at + M.bmHeight));
            const bits = guest.u16(at + M.bmBitsPixel);
            const header = at + M.SIZE;
            guest.set32(header + B.biSize, B.SIZE);
            guest.set32(header + B.biWidth, width);
            guest.set32(header + B.biHeight, -height);
            guest.set16(header + B.biPlanes, 1);
            guest.set16(header + B.biBitCount, 32);
            if (width <= 0 || !height)
            {
                return null;
            }
            const pixels = allocate(width * height * 4);
            let handed = false;
            try
            {
                const dc = call('gdi32', 'CreateCompatibleDC', [0]);
                if (!dc)
                {
                    return null;
                }
                try
                {
                    const lines = call('gdi32', 'GetDIBits',
                        [dc, handle, 0, height, pixels, header, 0]);
                    if (lines !== height)
                    {
                        return null;
                    }
                }
                finally
                {
                    call('gdi32', 'DeleteDC', [dc]);
                }
                handed = true;
                return { width, height, at: pixels, alpha: bits === 32,
                    transfer: true, free: ()=>host.heap.free(pixels) };
            }
            finally
            {
                if (!handed)
                {
                    host.heap.free(pixels);
                }
            }
        }
        finally
        {
            host.heap.free(at);
        }
    };

    /** @param {number} handle */
    const iconOf = handle=>{
        const at = allocate(I.SIZE);
        let mask = null;
        let colour = null;
        try
        {
            if (call('user32', 'GetIconInfo', [handle, at]) === 0)
            {
                return null;
            }
            const maskHandle = guest.u32(at + I.hbmMask);
            const colourHandle = guest.u32(at + I.hbmColor);
            try
            {
                if (!maskHandle)
                {
                    return null;
                }
                if (colourHandle)
                {
                    colour = bitmapOf(colourHandle);
                    if (!colour)
                    {
                        return null;
                    }
                }
                // Alpha wins over the mask. Only expand the mask if needed.
                if (!colour || !guest.foldBytes(colour.at, colour.width * colour.height * 4,
                    alphaPresent, false))
                {
                    mask = bitmapOf(maskHandle);
                    if (!mask)
                    {
                        return null;
                    }
                }
            }
            finally
            {
                try
                {
                    if (maskHandle)
                    {
                        call('gdi32', 'DeleteObject', [maskHandle]);
                    }
                }
                finally
                {
                    if (colourHandle)
                    {
                        call('gdi32', 'DeleteObject', [colourHandle]);
                    }
                }
            }
            if (mask)
            {
                const width = mask.width;
                const height = colour ? colour.height : mask.height >> 1;
                if (!height || (colour && (colour.width !== width || height !== mask.height)))
                {
                    return null;
                }
                const length = width * height * 4;
                const pixels = colour ? colour.at : mask.at + length;
                const maskAt = mask.at;
                // The colour pixels (or lower XOR half) already occupy the
                // result. Only alpha depends on the independent AND plane.
                for (let i = 0; i < length; i += 4)
                {
                    guest.set8(pixels + i + 3, guest.u8(maskAt + i) ? 0 : 255);
                }
                if (!colour)
                {
                    // Monochrome masks store AND above XOR. Only the bottom
                    // half belongs in the resulting bitmap.
                    const free = mask.free;
                    mask = null;
                    return { width, height, at: pixels, alpha: true, free };
                }
            }
            const image = colour;
            colour = null;
            return image && { ...image, alpha: true };
        }
        finally
        {
            mask?.free();
            colour?.free();
            host.heap.free(at);
        }
    };
    return { bitmapOf, iconOf };
}

/**
 * The exports, and the classes registered with COM.
 *
 * @param {import('./kit.js').CodecsHost} host
 * @returns {Record<string, { sig: string, handler: (args: number[]) => any }>}
 */
export function createWindowscodecs(host){
    const codecs = createCodecs(host);
    const { kit } = codecs;
    for (const [clsid, maker] of codecs.classes)
    {
        host.registry.registerClass(clsid, ()=>kit.definitionOf(maker()));
    }

    /**
     * A proxy: the method of the object in the first argument.
     *
     * @param {string} iface @param {string} name
     */
    const proxy = (iface, name)=>{
        const { methods } = flatten(iface);
        const slot = methods.findIndex(([m])=>m === name);
        return {
            sig: proxySig(iface, methods[slot][2]),
            /** @param {number[]} args */
            handler: ([pointer, ...rest])=>{
                const object = pointer ? host.objectAt(wholeAddress(pointer)) : null;
                const record = object?.interfaceFor?.(INTERFACES[iface].iid);
                const method = record?.methods.find((/** @type {any} */ m)=>m.name === name);
                return method?.invoke ? method.invoke(object, rest)
                    : passed(3 + slot, pointer, rest);
            },
        };
    };

    /**
     * A call of a program's own object, by slot.
     *
     * @param {number} slot @param {number} pointer @param {number[]} args
     */
    const passed = (slot, pointer, args)=>(pointer
        ? kit.method(host.currentThread(), pointer, slot, args) : 0x80070057 | 0);

    const proxies = [
        ...Object.entries(PROXIES).flatMap(([iface, names])=>names.map(name=>proxy(iface, name))),
        ...Object.entries(FOREIGN).flatMap(([iface, methods])=>methods.map(([slot, sig])=>({
            sig: proxySig(iface, sig),
            handler: (/** @type {number[]} */ [pointer, ...rest])=>
                passed(slot, pointer, rest),
        }))),
    ];

    /** @param {string} sig */
    const refused = sig=>({ sig, handler: ()=>{
        kit.diverge(partsOf(sig).name, 'not provided');
        return E_NOTIMPL;
    } });

    return {
        ...Object.fromEntries(proxies.map(spec=>[partsOf(spec.sig).name, spec])),
        WICCreateImagingFactory_Proxy: {
            sig: 'HRESULT WICCreateImagingFactory_Proxy(UINT SDKVersion, '
            + 'IWICImagingFactory **)',
            handler: (/** @type {number[]} */ [, out])=>kit.hand(codecs.makeFactory(),
                'IWICImagingFactory', wholeAddress(out)),
        },
        WICConvertBitmapSource: { sig: 'HRESULT WICConvertBitmapSource(REFWICPixelFormatGUID, '
                                      + 'IWICBitmapSource *, IWICBitmapSource **)',
        handler: (/** @type {number[]} */ [format, source, out])=>
            codecs.convertBitmapSource(wholeAddress(format), wholeAddress(source),
                wholeAddress(out)) },
        WICCreateBitmapFromSection: {
            sig: 'HRESULT WICCreateBitmapFromSection(UINT width, UINT height, '
                + 'REFWICPixelFormatGUID pixelFormat, HANDLE hSection, UINT stride, UINT offset, '
                + 'IWICBitmap **ppIBitmap)',
            handler: codecs.bitmapFromSection,
        },
        WICCreateBitmapFromSectionEx: {
            sig: 'HRESULT WICCreateBitmapFromSectionEx(UINT width, UINT height, '
                + 'REFWICPixelFormatGUID pixelFormat, HANDLE hSection, UINT stride, UINT offset, '
                + 'WICSectionAccessLevel desiredAccessLevel, IWICBitmap **ppIBitmap)',
            handler: codecs.bitmapFromSection,
        },
        WICCreateColorContext_Proxy: {
            sig: 'HRESULT WICCreateColorContext_Proxy(IWICImagingFactory *, '
            + 'IWICColorContext **)',
            handler: (/** @type {number[]} */ [factory, out])=>(factory === 0 ? 0x80070057 | 0
                : kit.hand(codecs.makeColorContext(), 'IWICColorContext', wholeAddress(out))),
        },
        WICMapGuidToShortName: refused('HRESULT WICMapGuidToShortName(REFGUID guid, UINT cchName, '
            + 'WCHAR *wzName, UINT *pcchActual)'),
        WICMapSchemaToName: refused('HRESULT WICMapSchemaToName(REFGUID guidMetadataFormat, '
            + 'LPWSTR pwzSchema, UINT cchName, WCHAR *wzName, UINT *pcchActual)'),
        WICMapShortNameToGuid: refused(
            'HRESULT WICMapShortNameToGuid(const WCHAR *wzName, GUID *pguid)'),
        WICSetEncoderFormat_Proxy: refused('HRESULT WICSetEncoderFormat_Proxy('
            + 'IWICBitmapSource *pSourceIn, IWICPalette *pIPalette, '
            + 'IWICBitmapFrameEncode *pIFrameEncode, IWICBitmapSource **ppSourceOut)'),
        DllCanUnloadNow: { sig: 'HRESULT DllCanUnloadNow(void)', handler: ()=>S_FALSE },
        DllRegisterServer: { sig: 'HRESULT DllRegisterServer(void)', handler: ()=>0 },
        DllUnregisterServer: { sig: 'HRESULT DllUnregisterServer(void)', handler: ()=>0 },
    };
}
