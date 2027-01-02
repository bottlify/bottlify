/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { writeRecords } from '../../../system/records.js';
/**
 * The standard picture object: what OleCreatePictureIndirect wraps around a
 * bitmap, an icon or a metafile a program already has, and what
 * OleLoadPicture makes out of the bytes of an image in a stream -- a BMP, a
 * JPEG, a PNG, an icon, a Windows or enhanced metafile, or any of them behind
 * the "lt" header a saved StdPicture carries.
 *
 * One object, IPicture and its dispinterface IPictureDisp. Its size is in
 * HIMETRIC (hundredths of a millimetre) at the screen's 96 pixels an inch,
 * and Render's source rectangle is in the same units with y running up, so
 * a program draws the whole picture upright by naming its height as the
 * source's top and minus its height as the source's height. A picture made
 * with fOwn gives back its handle when the last reference goes.
 */

import { ICONINFO } from '../user32/structs.js';
import { BITMAP_LAYOUT } from '../gdi32/structs.js';
import { decodeJpeg } from '../../media/internal/jpeg.js';
import { isPng, readPng } from '../../media/internal/png.js';
import { decodeGifIndexed, isGif } from '../../media/internal/gif.js';
import { GuestStream } from '../common/guest-stream.js';
import { OwnedBytes } from '../common/owned-bytes.js';
import { wholeAddress } from '../common/pointers.js';
import { DISPPARAMS, VARIANT } from '../common/variant.js';
import { IUNKNOWN_METHODS } from '../ole32/objects.js';
import { struct, union } from '../../../system/layout.js';
import { partsOf } from '../../../system/signature.js';
import { WHOLE, withGuestBytes } from '../common/guest.js';
import { guestFields } from '../../../system/port.js';
import { roomDenied } from '../../../system/byte-range.js';
import { afterWait } from '../after-wait.js';

export const IID_IPICTURE = '{7BF80980-BF32-101A-8BBB-00AA00300CAB}';
export const IID_IPICTUREDISP = '{7BF80981-BF32-101A-8BBB-00AA00300CAB}';
const IID_IDISPATCH = '{00020400-0000-0000-C000-000000000046}';
const IID_IUNKNOWN = '{00000000-0000-0000-C000-000000000046}';
const IID_IPERSIST = '{0000010C-0000-0000-C000-000000000046}';
const IID_IPERSISTSTREAM = '{00000109-0000-0000-C000-000000000046}';
/** CLSID_StdPicture {0BE35204-8F91-11CE-9DE3-00AA004BB851}, as its bytes. */
const CLSID_STDPICTURE_BYTES = Uint8Array.from([0x04, 0x52, 0xe3, 0x0b, 0x91, 0x8f, 0xce, 0x11,
    0x9d, 0xe3, 0x00, 0xaa, 0x00, 0x4b, 0xb8, 0x51]);

/** PICTYPE_*: what a picture holds. */
export const PICTYPE = Object.freeze({
    UNINITIALIZED: -1, NONE: 0, BITMAP: 1, METAFILE: 2, ICON: 3, ENHMETAFILE: 4,
});

const S_OK = 0;
const E_POINTER = 0x80004003 | 0;
const E_INVALIDARG = 0x80070057 | 0;
const E_FAIL = 0x80004005 | 0;
const E_UNEXPECTED = 0x8000ffff | 0;
const E_NOINTERFACE = 0x80004002 | 0;
const S_FALSE = 1;
const E_OUTOFMEMORY = 0x8007000e | 0;
/** CTL_E_INVALIDPICTURE: bytes that are no picture this object can hold. */
export const CTL_E_INVALIDPICTURE = 0x800a01e1 | 0;
const DISP_E_MEMBERNOTFOUND = 0x80020003 | 0;
const DISP_E_UNKNOWNNAME = 0x80020006 | 0;
const DISP_E_BADINDEX = 0x8002000b | 0;
const DISP_E_BADPARAMCOUNT = 0x8002000e | 0;

/** get_Attributes' bits. */
const PICTURE_SCALABLE = 0x1;
const PICTURE_TRANSPARENT = 0x2;

/** The Picture dispinterface's members, by DISPID. */
const DISPIDS = new Map([['handle', 0], ['hpal', 2], ['type', 3], ['width', 4], ['height', 5],
    ['render', 6]]);
const DISPATCH_METHOD = 1;
const DISPATCH_PROPERTYGET = 2;
const DISPATCH_PROPERTYPUT = 4;
const VT_I2 = 2;
const VT_I4 = 3;
/** PICTDESC (olectl.h): a bitmap's palette or a metafile's extent follows the handle. */
const PICTDESC = struct([['cbSizeofstruct', 'u32'], ['picType', 'u32'], ['handle', 'ptr'],
    [null, union([['hpal', 'ptr'], [['xExt', 'i32'], ['yExt', 'i32']]])]]);
/** The least size taken: through the handle, as its 32-bit form is laid out. */
const PICTDESC_LEAST = 12;

/** The screen's pixels an inch, and HIMETRIC units an inch. */
const PIXELS_PER_INCH = 96;
const HIMETRIC_PER_INCH = 2540;

const SRCCOPY = 0x00cc0020;
const DI_NORMAL = 3;
const SM_CXICON = 11;
const SM_CYICON = 12;
const BI_RGB = 0;
/** BI_BITFIELDS: uncompressed, with masks for the colours after the header. */
const BI_BITFIELDS = 3;
/** BI_RLE8 and BI_RLE4: runs of 8- and 4-bit indices. */
const BI_RLE8 = 1;
const BI_RLE4 = 2;
const DIB_RGB_COLORS = 0;
const CBM_INIT = 4;
/** The header a StdPicture's persisted form starts with: "lt", then the size of what follows. */
const SAVED_PICTURE = 0x0000746c;
/** The header a saved picture starts with: the key and the size after it. */
const SAVED_HEADER = 8;
/** What readPicture answers for a saved picture with nothing in it. */
const INVALID_PICTURE = Symbol('invalid picture');
/** An Aldus placeable metafile's key, ahead of a Windows metafile and its 22-byte header. */
const PLACEABLE_KEY = 0x9ac6cdd7;
const PLACEABLE_HEADER = 22;
/** The most of a stream OleLoadPicture reads when it is not told how much: 64 MiB. */
const MOST_BYTES = 64 << 20;
const READ_PIECE = 0x10000;
/** IStream::Read, IStream::Write. */
const STREAM_READ = 3;
const STREAM_WRITE = 4;

/** @param {number} value */
const toHimetric = value=>Math.round(value * HIMETRIC_PER_INCH / PIXELS_PER_INCH);

/**
 * @typedef {Object} PictureState
 * @property {number} type          PICTYPE
 * @property {number} handle
 * @property {number} hpal
 * @property {number} width         HIMETRIC
 * @property {number} height        HIMETRIC
 * @property {number} pixelWidth    a bitmap's or an icon's own size; 0 for a metafile
 * @property {number} pixelHeight
 * @property {boolean} own          its handle is given back when the last reference goes
 * @property {boolean} keep         KeepOriginalFormat
 * @property {OwnedBytes | PictureBlock | null} source
 * @property {Uint8Array | null} original  the bytes it was loaded from
 * @property {number} curDC
 */

/**
 * @typedef {Object} PictureHost
 * @property {import('../common/guest.js').Guest} guest  the guest's memory at the process's width
 * @property {(bytes: number) => number} allocate
 * @property {(address: number) => void} free
 * @property {(address: number, bytes: number, trim?: boolean) => boolean} [resize]
 * @property {(name: string, args: number[]) => any} gdi32
 * @property {(name: string, args: number[]) => any} user32
 * @property {(object: any, interfaceId: string) => number} publish
 * @property {(state: PictureState, interfaces: Record<string, readonly any[]>,
 *     destroy: () => void) => any} adapt
 * @property {(entry: number, args: number[], thread?: unknown) => any} call
 * @property {() => unknown} callerThread
 * @property {(api: string, detail: string, kind?: 'loss') => void} [divergence]
 */

/**
 * An IStream writes into the very guest block later passed to Write.
 * Keep the address, never a translated view across a call. The first
 * eight bytes serve as pcbRead while loading and as the persisted header
 * while saving. A reentrant Release waits for any pending Write.
 */
class PictureBlock extends GuestStream {
    /** @param {PictureHost} host @param {number} [at] @param {number} [used] */
    constructor(host, at = 0, used = 0){
        super(host.guest, host, SAVED_HEADER, at, used);
        this.host = host;
    }

    /** @param {number} stream @param {boolean} saved @param {number} sizeOut */
    async write(stream, saved, sizeOut){
        const { guest } = this.host;
        this.refs++;
        try
        {
            const header = saved ? SAVED_HEADER : 0;
            const at = this.start - header;
            if (saved)
            {
                guest.set32(at, SAVED_PICTURE);
                guest.set32(at + 4, this.used);
            }
            const hr = (await this.host.call(guest.method(stream, STREAM_WRITE),
                [stream, at, this.used + header, 0], this.host.callerThread())) | 0;
            if (sizeOut && hr >= 0)
            {
                guest.set32(sizeOut, this.used);
            }
            return hr;
        }
        finally
        {
            this.dispose();
        }
    }
}

/** @param {PictureHost} host */
export function createPictureObjects(host){
    const after = afterWait(host);
    const { guest } = host;
    const PV = VARIANT.at(guest.pointerSize);
    const DP = DISPPARAMS.at(guest.pointerSize);
    const PD = PICTDESC.at(guest.pointerSize);
    const iconLayout = ICONINFO.at(guest.pointerSize);
    /**
     * Guest memory holding `bytes` (or that many zeroes, made in the block)
     * while `use` runs, given back after; null when there is none.
     *
     * @template T
     * @param {Uint8Array | number} bytes @param {(address: number) => T} use
     * @param {number} [tail] Extra zeroed bytes for an output pointer.
     * @returns {T | null}
     */
    const lend = (bytes, use, tail = 0)=>{
        const length = typeof bytes === 'number' ? bytes : bytes.length;
        const at = wholeAddress(host.allocate(Math.max(length + tail, 4)));
        if (at === 0)
        {
            return null;
        }
        try
        {
            if (typeof bytes === 'number')
            {
                guest.fill(at, 0, length + tail);
            }
            else
            {
                guest.setBytes(at, bytes);
                if (tail)
                {
                    guest.fill(at + length, 0, tail);
                }
            }
            return use(at);
        }
        finally
        {
            host.free(at);
        }
    };

    /**
     * `lend` for a call whose answer may still be on its way: the memory is
     * given back once it has come.
     *
     * @param {number} size @param {(address: number) => any} use
     * @returns {number | Promise<number>}
     */
    const lendUntil = (size, use)=>{
        const at = wholeAddress(host.allocate(Math.max(size, 4)));
        if (at === 0)
        {
            return E_OUTOFMEMORY;
        }
        let pending = false;
        try
        {
            const answer = use(at);
            if (typeof answer?.then !== 'function')
            {
                return answer | 0;
            }
            const result = Promise.resolve(answer).then(value=>value | 0)
                .finally(()=>host.free(at));
            pending = true;
            return result;
        }
        finally
        {
            if (!pending)
            {
                host.free(at);
            }
        }
    };

    /**
     * A bitmap's size in pixels, through GetObject's BITMAP.
     *
     * @param {number} bitmap
     */
    const bitmapSize = bitmap=>{
        const layout = BITMAP_LAYOUT.at(guest.pointerSize);
        return lend(layout.SIZE, at=>{
            if ((host.gdi32('GetObjectW', [bitmap, layout.SIZE, at]) | 0) === 0)
            {
                return null;
            }
            return { width: guest.i32(at + layout.bmWidth),
                height: Math.abs(guest.i32(at + layout.bmHeight)),
                depth: guest.u16(at + layout.bmBitsPixel) * guest.u16(at + layout.bmPlanes) };
        });
    };

    /**
     * A file can be measured without rendering. A writer calls fill synchronously
     * while the image handles are live, before handing its block to IStream.
     * @typedef {(size: number, fill: (at: number) => boolean) => number | Promise<number>} FileUse
     */

    /**
     * A BMP or a single-image ICO. GDI puts the DIB and optional AND mask
     * straight into their final positions in the stream's guest block.
     * @param {number} bitmap @param {boolean} icon @param {number} mask
     * @param {FileUse} use
     */
    const bitmapFile = (bitmap, icon, mask, use)=>{
        const size = bitmapSize(bitmap);
        if (!size)
        {
            return null;
        }
        const { width, height, depth } = size;
        const bitCount = depth <= 1 ? 1 : depth <= 4 ? 4 : depth <= 8 ? 8 : 24;
        const colours = bitCount <= 8 ? 1 << bitCount : 0;
        const imageBytes = ((width * bitCount + 31) >>> 5) * 4 * height;
        const infoBytes = 40 + colours * 4;
        const maskBytes = mask === 0 ? 0 : ((width + 31) >>> 5) * 4 * height;
        const header = icon ? 22 : 14;
        const length = header + infoBytes + imageBytes + maskBytes;
        return use(length, file=>{
            guest.fill(file, 0, length);
            const info = file + header;
            if (icon)
            {
                guest.set16(file + 2, 1);
                guest.set16(file + 4, 1);
                guest.set8(file + 6, width >= 256 ? 0 : width);
                guest.set8(file + 7, height >= 256 ? 0 : height);
                guest.set8(file + 8, bitCount < 8 ? colours : 0);
                guest.set16(file + 10, 1);
                guest.set16(file + 12, bitCount);
                guest.set32(file + 14, length - header);
                guest.set32(file + 18, header);
            }
            else
            {
                guest.set16(file, 0x4d42);
                guest.set32(file + 2, length);
                guest.set32(file + 10, header + infoBytes);
            }
            guest.set32s(info, [40, width, height, bitCount << 16 | 1, BI_RGB, imageBytes]);
            guest.set32(info + 32, colours);
            const bits = info + infoBytes;
            const screen = host.user32('GetDC', [0]) >>> 0;
            try
            {
                if ((host.gdi32('GetDIBits',
                    [screen, bitmap, 0, height, bits, info, DIB_RGB_COLORS]) | 0) === 0)
                {
                    return false;
                }
                // Restore the file's counts after GDI filled the header.
                guest.set32(info + 32, colours);
                if (icon)
                {
                    guest.set32(info + 8, height * 2);
                    guest.set32(info + 20, 0);
                }
                return mask === 0 || lend(48, at=>{
                    guest.set32s(at, [40, width, height, 1 << 16 | 1]);
                    const rows = host.gdi32('GetDIBits',
                        [screen, mask, 0, height, bits + imageBytes, at, DIB_RGB_COLORS]);
                    return (rows | 0) !== 0;
                }) === true;
            }
            finally
            {
                host.user32('ReleaseDC', [0, screen]);
            }
        });
    };

    /** @param {number} icon @param {FileUse} use */
    const iconFile = (icon, use)=>lend(iconLayout.SIZE, at=>{
        if ((host.user32('GetIconInfo', [icon, at]) | 0) === 0)
        {
            return null;
        }
        const mask = guest.iptr(at + iconLayout.hbmMask);
        const colour = guest.iptr(at + iconLayout.hbmColor);
        try
        {
            if (mask === 0)
            {
                return null;
            }
            return colour === 0 ? bitmapFile(mask, true, 0, use)
                : bitmapFile(colour, true, mask, use);
        }
        finally
        {
            host.gdi32('DeleteObject', [mask]);
            if (colour !== 0)
            {
                host.gdi32('DeleteObject', [colour]);
            }
        }
    });

    /**
     * @param {PictureState} state @param {boolean} saved @param {boolean} copy
     * @param {FileUse} use
     */
    const pictureFile = (state, saved, copy, use)=>{
        const { original, handle, type } = state;
        if (original)
        {
            return use(original.length, at=>{
                guest.setBytes(at, original);
                return true;
            });
        }
        if (!copy)
        {
            return null;
        }
        switch (type)
        {
            case PICTYPE.BITMAP:
                return bitmapFile(handle, false, 0, use);
            case PICTYPE.ICON:
                return iconFile(handle, use);
            case PICTYPE.ENHMETAFILE:
            {
                const size = host.gdi32('GetEnhMetaFileBits', [handle, 0, 0]) >>> 0;
                return size === 0 ? null : use(size, at=>
                    (host.gdi32('GetEnhMetaFileBits', [handle, size, at]) >>> 0) === size);
            }
            case PICTYPE.NONE:
            case PICTYPE.UNINITIALIZED:
                return saved ? use(0, ()=>true) : null;
            default:
                return null;
        }
    };

    /**
     * An enhanced metafile's frame, which is in HIMETRIC already.
     *
     * @param {number} metafile @returns {{ width: number, height: number }}
     */
    const enhancedSize = metafile=>lend(100, at=>{
        if ((host.gdi32('GetEnhMetaFileHeader', [metafile, 100, at]) | 0) === 0)
        {
            return { width: 0, height: 0 };
        }
        // rclFrame: left, top, right, bottom.
        return { width: guest.i32(at + 32) - guest.i32(at + 24),
            height: guest.i32(at + 36) - guest.i32(at + 28) };
    }) ?? { width: 0, height: 0 };

    /** @param {PictureState} state */
    const destroy = state=>{
        state.source?.dispose();
        state.source = null;
        state.original = null;
        if (!state.own || state.handle === 0)
        {
            return;
        }
        switch (state.type)
        {
            case PICTYPE.BITMAP:
                host.gdi32('DeleteObject', [state.handle]);
                break;
            case PICTYPE.ICON:
                host.user32('DestroyIcon', [state.handle]);
                break;
            case PICTYPE.METAFILE:
                host.gdi32('DeleteMetaFile', [state.handle]);
                break;
            case PICTYPE.ENHMETAFILE:
                host.gdi32('DeleteEnhMetaFile', [state.handle]);
                break;
            default:
                break;
        }
    };

    /**
     * Draws the picture's source rectangle, in HIMETRIC with y up, into
     * (x, y, cx, cy) of the DC.
     *
     * @param {PictureState} state @param {number[]} box
     * @returns {number | Promise<number>}
     */
    const render = (state, [hdc, x, y, cx, cy, xSrc, ySrc, cxSrc, cySrc])=>{
        if ((cx | 0) === 0 || (cy | 0) === 0 || (cxSrc | 0) === 0 || (cySrc | 0) === 0)
        {
            return E_INVALIDARG;
        }
        switch (state.type)
        {
            case PICTYPE.BITMAP:
            {
                const { pixelWidth: w, pixelHeight: h, width: hw, height: hh } = state;
                const xs = Math.round((xSrc | 0) * w / hw);
                const ys = Math.round((hh - (ySrc | 0)) * h / hh);
                const ws = Math.round((cxSrc | 0) * w / hw);
                const hs = Math.round(-(cySrc | 0) * h / hh);
                const memoryDc = host.gdi32('CreateCompatibleDC', [hdc]) >>> 0;
                if (memoryDc === 0)
                {
                    return E_FAIL;
                }
                const previous = host.gdi32('SelectObject', [memoryDc, state.handle]) >>> 0;
                return after(host.gdi32('StretchBlt', [hdc, x, y, cx, cy, memoryDc, xs, ys, ws, hs,
                    SRCCOPY]), ()=>{
                    host.gdi32('SelectObject', [memoryDc, previous]);
                    host.gdi32('DeleteDC', [memoryDc]);
                    return S_OK;
                });
            }
            case PICTYPE.ICON:
                return after(host.user32('DrawIconEx', [hdc, x, y, state.handle, cx, cy, 0, 0,
                    DI_NORMAL]), ()=>S_OK);
            case PICTYPE.ENHMETAFILE:
            {
                return after(lendUntil(16, at=>{
                    guest.set32(at, x);
                    guest.set32(at + 4, y);
                    guest.set32(at + 8, (x | 0) + (cx | 0));
                    guest.set32(at + 12, (y | 0) + (cy | 0));
                    return host.gdi32('PlayEnhMetaFile', [hdc, state.handle, at]);
                }), ()=>S_OK);
            }
            case PICTYPE.METAFILE:
                host.divergence?.('IPicture::Render',
                    'a Windows metafile is played at its own origin and size, not fitted to the'
                    + ' rectangle');
                return after(host.gdi32('PlayMetaFile', [hdc, state.handle]), ()=>S_OK);
            case PICTYPE.NONE:
                return S_OK;
            default:
                return E_FAIL;
        }
    };

    /**
     * @param {PictureState} state @param {number} stream @param {boolean} saved
     * @param {boolean} copy @param {number} [sizeOut]
     */
    const writeStream = (state, stream, saved, copy, sizeOut = 0)=>{
        if (state.source instanceof PictureBlock)
        {
            return state.source.write(stream, saved, sizeOut);
        }
        const header = saved ? SAVED_HEADER : 0;
        const result = pictureFile(state, saved, copy, (length, fill)=>{
            const size = header + length;
            const written = lendUntil(size, at=>{
                if (saved)
                {
                    guest.set32(at, SAVED_PICTURE);
                    guest.set32(at + 4, length);
                }
                if (!fill(at + header))
                {
                    return E_FAIL;
                }
                return host.call(guest.method(stream, STREAM_WRITE), [stream, at, size, 0],
                    host.callerThread());
            });
            if (sizeOut === 0)
            {
                return written;
            }
            return after(written, hr=>{
                if ((hr | 0) >= 0)
                {
                    guest.set32(sizeOut, length);
                }
                return hr | 0;
            });
        });
        if (result === null)
        {
            host.divergence?.(saved ? 'IPersistStream::Save' : 'IPicture::SaveAsFile',
                `a picture of type ${state.type} is not written as a file`, 'loss');
            return E_FAIL;
        }
        return result;
    };

    /**
     * @param {string} sig  one out, a dword or a handle as the signature says
     * @param {(state: PictureState) => number} get
     */
    const getter = (sig, get)=>({
        sig, name: partsOf(sig).name,
        /** @param {{ state: PictureState }} object @param {number[]} args */
        invoke: (object, [out])=>{
            if (out === 0)
            {
                return E_POINTER;
            }
            if (sig.includes('HDC'))
            {
                guest.setPtr(out, get(object.state));
            }
            else
            {
                guest.set32(out, get(object.state));
            }
            return S_OK;
        },
    });

    const PICTURE_METHODS = Object.freeze([
        ...IUNKNOWN_METHODS,
        getter('HRESULT get_Handle(OLE_HANDLE *pHandle)', state=>state.handle),
        { sig: 'HRESULT get_hPal(OLE_HANDLE *phPal)',
            name: 'get_hPal',
            /** @param {{ state: PictureState }} object @param {number[]} args */
            invoke: ({ state }, [out])=>{
                if (out === 0)
                {
                    return E_POINTER;
                }
                if (state.type !== PICTYPE.BITMAP && state.type !== PICTYPE.NONE
                    && state.type !== PICTYPE.UNINITIALIZED)
                {
                    return E_FAIL;
                }
                guest.set32(out, state.hpal);
                return S_OK;
            } },
        { sig: 'HRESULT get_Type(SHORT *pType)',
            name: 'get_Type',
            /** @param {{ state: PictureState }} object @param {number[]} args */
            invoke: ({ state }, [out])=>{
                if (out === 0)
                {
                    return E_POINTER;
                }
                guest.set16(out, state.type);
                return S_OK;
            } },
        getter('HRESULT get_Width(OLE_XSIZE_HIMETRIC *pWidth)', state=>state.width),
        getter('HRESULT get_Height(OLE_YSIZE_HIMETRIC *pHeight)', state=>state.height),
        { sig: 'HRESULT Render(HDC hDC, LONG x, LONG y, LONG cx, LONG cy, OLE_XPOS_HIMETRIC '
                + 'xSrc, OLE_YPOS_HIMETRIC ySrc, OLE_XSIZE_HIMETRIC cxSrc, OLE_YSIZE_HIMETRIC '
                + 'cySrc, LPCRECT pRcWBounds)',
        name: 'Render',
        /** @param {{ state: PictureState }} object @param {number[]} args */
        invoke: ({ state }, args)=>render(state, args) },
        { sig: 'HRESULT set_hPal(OLE_HANDLE hPal)',
            name: 'set_hPal',
            /** @param {{ state: PictureState }} object @param {number[]} args */
            invoke: ({ state }, [palette])=>{
                if (state.type !== PICTYPE.BITMAP)
                {
                    return E_FAIL;
                }
                state.hpal = palette >>> 0;
                return S_OK;
            } },
        getter('HRESULT get_CurDC(HDC *phDC)', state=>state.curDC),
        { sig: 'HRESULT SelectPicture(HDC hDCIn, HDC *phDCOut, OLE_HANDLE *phBmpOut)',
            name: 'SelectPicture',
            /** @param {{ state: PictureState }} object @param {number[]} args */
            invoke: ({ state }, [hdc, dcOut, bitmapOut])=>{
                if (state.type !== PICTYPE.BITMAP)
                {
                    return E_FAIL;
                }
                if (dcOut !== 0)
                {
                    guest.setPtr(dcOut, state.curDC);
                }
                host.gdi32('SelectObject', [hdc, state.handle]);
                state.curDC = hdc >>> 0;
                if (bitmapOut !== 0)
                {
                    guest.set32(bitmapOut, state.handle);
                }
                return S_OK;
            } },
        { sig: 'HRESULT get_KeepOriginalFormat(BOOL *pKeep)',
            name: 'get_KeepOriginalFormat',
            /** @param {{ state: PictureState }} object @param {number[]} args */
            invoke: ({ state }, [out])=>{
                if (out === 0)
                {
                    return E_POINTER;
                }
                guest.set32(out, state.keep ? 1 : 0);
                return S_OK;
            } },
        { sig: 'HRESULT put_KeepOriginalFormat(BOOL keep)',
            name: 'put_KeepOriginalFormat',
            /** @param {{ state: PictureState }} object @param {number[]} args */
            invoke: ({ state }, [keep])=>{
                state.keep = (keep >>> 0) !== 0;
                return S_OK;
            } },
        { sig: 'HRESULT PictureChanged(void)',
            name: 'PictureChanged', invoke: ()=>S_OK },
        { sig: 'HRESULT SaveAsFile(LPSTREAM pStream, BOOL fSaveMemCopy, LONG *pCbSize)',
            name: 'SaveAsFile',
            /** @param {{ state: PictureState }} object @param {number[]} args */
            invoke: ({ state }, [stream, saveCopy, sizeOut])=>{
                if (stream === 0)
                {
                    return E_POINTER;
                }
                // A picture made from a handle has no file of its own; it is
                // written as one only when the caller asks for a copy in memory.
                return writeStream(state, stream, false, (saveCopy >>> 0) !== 0, sizeOut);
            } },
        { sig: 'HRESULT get_Attributes(DWORD *pDwAttr)',
            name: 'get_Attributes',
            /** @param {{ state: PictureState }} object @param {number[]} args */
            invoke: ({ state }, [out])=>{
                if (out === 0)
                {
                    return E_POINTER;
                }
                guest.set32(out, state.type === PICTYPE.ICON ? PICTURE_TRANSPARENT
                    : state.type === PICTYPE.METAFILE || state.type === PICTYPE.ENHMETAFILE
                        ? PICTURE_SCALABLE | PICTURE_TRANSPARENT : 0);
                return S_OK;
            } },
    ]);

    const DISPATCH_METHODS = Object.freeze([
        ...IUNKNOWN_METHODS,
        { sig: 'HRESULT GetTypeInfoCount(UINT *pctinfo)',
            name: 'GetTypeInfoCount',
            /** @param {unknown} object @param {number[]} args */
            invoke: (object, [out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                guest.set32(out, 0);
                return S_OK;
            } },
        { sig: 'HRESULT GetTypeInfo(UINT iTInfo, LCID lcid, ITypeInfo **ppTInfo)',
            name: 'GetTypeInfo', invoke: ()=>DISP_E_BADINDEX },
        { sig: 'HRESULT GetIDsOfNames(REFIID riid, LPOLESTR *rgszNames, UINT cNames, LCID lcid, '
                + 'DISPID *rgDispId)',
        name: 'GetIDsOfNames',
        /** @param {unknown} object @param {number[]} args */
        invoke: (object, [, names, count, , out])=>{
            let hr = S_OK;
            for (let index = 0; index < (count >>> 0); index++)
            {
                const name = guest.wstr(guest.ptr(names + index * guest.pointerSize),
                    WHOLE).toLowerCase();
                const id = index === 0 ? DISPIDS.get(name) : undefined;
                guest.set32(out + index * 4, id ?? -1);
                if (id === undefined)
                {
                    hr = DISP_E_UNKNOWNNAME;
                }
            }
            return hr;
        } },
        { sig: 'HRESULT Invoke(DISPID dispIdMember, REFIID riid, LCID lcid, WORD wFlags, '
                + 'DISPPARAMS *pDispParams, VARIANT *pVarResult, EXCEPINFO *pExcepInfo, UINT '
                + '*puArgErr)',
        name: 'Invoke',
        /** @param {{ state: PictureState }} object @param {number[]} args */
        invoke: ({ state }, [member, , , flags, params, result])=>{
            const id = member | 0;
            if ((flags & DISPATCH_PROPERTYGET) !== 0 && [0, 2, 3, 4, 5].includes(id))
            {
                if (result === 0)
                {
                    return S_OK;
                }
                const value = id === 0 ? state.handle : id === 2 ? state.hpal
                    : id === 3 ? state.type : id === 4 ? state.width : state.height;
                guest.fill(result, 0, PV.SIZE);
                guest.set16(result, id === 3 ? VT_I2 : VT_I4);
                guest.set32(result + PV.value, value | 0);
                return S_OK;
            }
            if ((flags & DISPATCH_PROPERTYPUT) !== 0 && id === 2)
            {
                if (params === 0 || guest.u32(params + DP.cArgs) < 1
                        || state.type !== PICTYPE.BITMAP)
                {
                    return params === 0 ? E_INVALIDARG : DISP_E_BADPARAMCOUNT;
                }
                state.hpal = guest.u32(guest.ptr(params + DP.rgvarg) + PV.value);
                return S_OK;
            }
            if ((flags & DISPATCH_METHOD) !== 0 && id === 6)
            {
                host.divergence?.('IPictureDisp::Invoke',
                    'Render is called through IPicture, not through the dispinterface');
            }
            return DISP_E_MEMBERNOTFOUND;
        } },
    ]);

    const PERSIST_STREAM_METHODS = Object.freeze([
        ...IUNKNOWN_METHODS,
        { sig: 'HRESULT GetClassID(CLSID *pClassID)',
            name: 'GetClassID',
            /** @param {{ state: PictureState }} object @param {number[]} args */
            invoke: (object, [out])=>{
                if (out === 0)
                {
                    return E_POINTER;
                }
                guest.setBytes(out, CLSID_STDPICTURE_BYTES);
                return S_OK;
            } },
        { sig: 'HRESULT IsDirty(void)',
            name: 'IsDirty', invoke: ()=>S_FALSE },
        { sig: 'HRESULT Load(IStream *pStm)',
            name: 'Load',
            /** @param {{ state: PictureState }} object @param {number[]} args */
            invoke: ({ state }, [stream])=>{
                if (stream === 0)
                {
                    return E_POINTER;
                }
                return readPicture(stream, MOST_BYTES, host.callerThread()).then(loaded=>{
                    if (!loaded || loaded === INVALID_PICTURE)
                    {
                        return loaded ? CTL_E_INVALIDPICTURE : E_FAIL;
                    }
                    destroy(state);
                    Object.assign(state, loaded);
                    return S_OK;
                });
            } },
        { sig: 'HRESULT Save(IStream *pStm, BOOL fClearDirty)',
            name: 'Save',
            /** @param {{ state: PictureState }} object @param {number[]} args */
            invoke: ({ state }, [stream])=>{
                if (stream === 0)
                {
                    return E_POINTER;
                }
                return writeStream(state, stream, true, true);
            } },
        { sig: 'HRESULT GetSizeMax(ULARGE_INTEGER *pcbSize)',
            name: 'GetSizeMax',
            /** @param {{ state: PictureState }} object @param {number[]} args */
            invoke: ({ state }, [out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                if (state.source instanceof PictureBlock)
                {
                    guest.set32(out, SAVED_HEADER + state.source.used);
                    guest.set32(out + 4, 0);
                    return S_OK;
                }
                return pictureFile(state, true, true, length=>{
                    guest.set32(out, SAVED_HEADER + length);
                    guest.set32(out + 4, 0);
                    return S_OK;
                }) ?? E_FAIL;
            } },
    ]);

    const interfaces = Object.freeze({
        [IID_IPICTURE]: PICTURE_METHODS,
        [IID_IPERSISTSTREAM]: PERSIST_STREAM_METHODS,
        [IID_IPERSIST]: PERSIST_STREAM_METHODS,
        [IID_IPICTUREDISP]: DISPATCH_METHODS,
        [IID_IDISPATCH]: DISPATCH_METHODS,
    });

    /**
     * Publishes a picture as the interface asked for: IUnknown, IPicture,
     * IPictureDisp or IDispatch; anything else is E_NOINTERFACE, and the
     * picture goes (its handle with it, if it owns one).
     *
     * @param {PictureState} state @param {string} iid @param {number} out
     */
    const publish = (state, iid, out)=>{
        if (iid !== IID_IUNKNOWN && !(iid in interfaces))
        {
            guest.setPtr(out, 0);
            destroy(state);
            return E_NOINTERFACE;
        }
        let pointer;
        try
        {
            const adapter = host.adapt(state, interfaces, ()=>destroy(state));
            pointer = host.publish(adapter, iid === IID_IUNKNOWN ? IID_IPICTURE : iid);
        }
        finally
        {
            if (!pointer)
            {
                destroy(state);
            }
        }
        guest.setPtr(out, pointer);
        return pointer === 0 ? E_OUTOFMEMORY : S_OK;
    };

    /**
     * @param {number} type @param {number} handle
     * @returns {PictureState}
     */
    const made = (type, handle)=>({ type, handle: handle >>> 0, hpal: 0, width: 0, height: 0,
        pixelWidth: 0, pixelHeight: 0, own: false, keep: true, original: null,
        source: null, curDC: 0 });

    /** @param {PictureState} state @param {number} width @param {number} height */
    const sized = (state, width, height)=>{
        state.pixelWidth = width;
        state.pixelHeight = height;
        state.width = toHimetric(width);
        state.height = toHimetric(height);
        return state;
    };

    /** @param {number} icon */
    const iconPicture = icon=>sized(made(PICTYPE.ICON, icon),
        host.user32('GetSystemMetrics', [SM_CXICON]) | 0 || 32,
        host.user32('GetSystemMetrics', [SM_CYICON]) | 0 || 32);

    /**
     * A picture over what a PICTDESC names; null for a type it has none of.
     *
     * @param {number} desc
     * @returns {PictureState | null}
     */
    const fromDescription = desc=>{
        if (desc === 0)
        {
            return made(PICTYPE.UNINITIALIZED, 0);
        }
        const type = guest.u32(desc + PD.picType) | 0;
        const handle = guest.u32(desc + PD.handle);
        switch (type)
        {
            case PICTYPE.UNINITIALIZED:
            case PICTYPE.NONE:
                return made(type, 0);
            case PICTYPE.BITMAP:
            {
                const state = made(type, handle);
                state.hpal = guest.u32(desc + PD.hpal);
                const size = bitmapSize(handle);
                return size ? sized(state, size.width, size.height) : state;
            }
            case PICTYPE.ICON:
                return iconPicture(handle);
            case PICTYPE.METAFILE:
            {
                const state = made(type, handle);
                state.width = guest.i32(desc + PD.xExt);
                state.height = guest.i32(desc + PD.yExt);
                return state;
            }
            case PICTYPE.ENHMETAFILE:
            {
                const state = made(type, handle);
                const size = enhancedSize(handle);
                state.width = size.width;
                state.height = size.height;
                return state;
            }
            default:
                return null;
        }
    };

    /**
     * The bits pointer following the BITMAPINFO has the guest's pointer width.
     * @param {number} info @param {number} headerBytes
     * @param {(bits: number) => void} write @param {number} [out]
     */
    const fillSection = (info, headerBytes, write, out = info + headerBytes)=>{
        const bitmap = host.gdi32('CreateDIBSection', [0, info, DIB_RGB_COLORS, out, 0, 0]) >>> 0;
        if (bitmap !== 0)
        {
            try
            {
                const bits = guest.ptr(out);
                if (bits !== 0)
                {
                    write(bits);
                }
            }
            catch (e){
                host.gdi32('DeleteObject', [bitmap]);
                throw e;
            }
        }
        return bitmap;
    };

    /**
     * A bitmap of 32-bit pixels, top row first, BGRA, as a DIB section.
     *
     * @param {number} width @param {number} height @param {Uint8Array} bgra
     * @returns {number} the HBITMAP, 0 when it could not be made
     */
    const bitmapOf = (width, height, bgra)=>lend(40 + guest.pointerSize, info=>{
        guest.set32s(info, [40, width, -height, 32 << 16 | 1]);
        return fillSection(info, 40, bits=>guest.setBytes(bits, bgra));
    }) ?? 0;

    /**
     * A DIB section over a packed DIB - a BITMAPINFO and, `offset` bytes from
     * its start, the bits - with the bits copied in; 0 for a format a DIB
     * section cannot hold (run-length encoded) or bits the bytes do not have.
     *
     * @param {Uint8Array | number} dib @param {number} total @param {number} offset
     * @returns {number} the HBITMAP, or 0
     */
    const dibSectionOf = (dib, total, offset)=>{
        if (total < 40)
        {
            return 0;
        }
        const view = typeof dib === 'number' ? guestFields(guest, dib, 40)
            : new DataView(dib.buffer, dib.byteOffset, dib.byteLength);
        const width = view.getInt32(4, true);
        const height = Math.abs(view.getInt32(8, true));
        const depth = view.getUint16(14, true);
        const compression = view.getUint32(16, true);
        if (view.getUint32(0, true) < 40 || offset < 40 || offset > total)
        {
            return 0;
        }
        if ((compression === BI_RLE8 && depth === 8) || (compression === BI_RLE4 && depth === 4))
        {
            return expandedSectionOf(dib, offset);
        }
        if (compression !== BI_RGB && compression !== BI_BITFIELDS)
        {
            return 0;
        }
        const length = ((width * depth + 31) >>> 5) * 4 * height;
        if (offset + length > total)
        {
            return 0;
        }
        if (typeof dib === 'number')
        {
            // The input remains the picture's original file. Give GDI a separate
            // output slot so it cannot overwrite the first pixels.
            return lend(guest.pointerSize, out=>fillSection(dib, offset,
                bits=>guest.copy(bits, dib + offset, length), out)) ?? 0;
        }
        return lend(dib.subarray(0, offset), info=>fillSection(info, offset,
            bits=>guest.setBytes(bits, dib.subarray(offset, offset + length))),
        guest.pointerSize) ?? 0;
    };

    /**
     * An uncompressed DIB section of a run-length encoded DIB's depth and
     * colours, its rows expanded into it by SetDIBits, which reads the runs.
     *
     * @param {Uint8Array | number} dib @param {number} offset  where the runs start
     * @returns {number} the HBITMAP, or 0
     */
    const expandedSectionOf = (dib, offset)=>lend(typeof dib === 'number' ? offset : dib, info=>{
        // Only the header needs a writable copy for the temporary BI_RGB.
        if (typeof dib === 'number')
        {
            guest.copy(info, dib, offset);
        }
        const length = typeof dib === 'number' ? offset : dib.length;
        const runs = (typeof dib === 'number' ? dib : info) + offset;
        const out = Math.ceil((info + length) / guest.pointerSize) * guest.pointerSize;
        const compression = guest.u32(info + 16);
        const size = guest.u32(info + 20);
        guest.set32(info + 16, BI_RGB);
        guest.set32(info + 20, 0);
        const bitmap = host.gdi32('CreateDIBSection',
            [0, info, DIB_RGB_COLORS, out, 0, 0]) >>> 0;
        if (bitmap === 0)
        {
            return 0;
        }
        let copied = 0;
        try
        {
            guest.set32(info + 16, compression);
            guest.set32(info + 20, size);
            const rows = Math.abs(guest.i32(info + 8));
            const screen = host.user32('GetDC', [0]) >>> 0;
            try
            {
                copied = host.gdi32('SetDIBits',
                    [screen, bitmap, 0, rows, runs, info, DIB_RGB_COLORS]) >>> 0;
            }
            finally
            {
                host.user32('ReleaseDC', [0, screen]);
            }
            return copied === 0 ? 0 : bitmap;
        }
        finally
        {
            if (copied === 0)
            {
                host.gdi32('DeleteObject', [bitmap]);
            }
        }
    }, 2 * guest.pointerSize - 1) ?? 0;

    /**
     * Convert samples to bottom-up BGR in whole rows of the target section.
     * @param {ReturnType<typeof decodeJpeg>} image
     */
    const jpegSectionOf = image=>{
        const { width, height, components: n, samples } = image;
        const clamp = (/** @type {number} */ v)=>Math.max(0, Math.min(255, Math.round(v)));
        const ycc = n === 3 ? !image.adobe || image.transform === 1
            : n === 4 && image.transform === 2;
        const stride = ((width * 24 + 31) >>> 5) * 4;
        return lend(40 + guest.pointerSize, info=>{
            guest.set32s(info, [40, width, height, 24 << 16 | 1]);
            return fillSection(info, 40, bits=>writeRecords(guest, bits, stride * height,
                (out, pos)=>{
                    for (let row = 0; row < out.length; row += stride)
                    {
                        const sourceRow = height - 1 - (pos + row) / stride;
                        let to = row;
                        let at = sourceRow * width * n;
                        for (let x = 0; x < width; x++, at += n)
                        {
                            let r = samples[at];
                            let g = n < 3 ? r : samples[at + 1];
                            let b = n < 3 ? r : samples[at + 2];
                            if (ycc)
                            {
                                const y = r;
                                const cb = g - 128;
                                const cr = b - 128;
                                r = clamp(y + 1.402 * cr);
                                g = clamp(y - 0.344136 * cb - 0.714136 * cr);
                                b = clamp(y + 1.772 * cb);
                            }
                            if (n === 4)
                            {
                                const k = samples[at + 3];
                                r = clamp(r * k / 255);
                                g = clamp(g * k / 255);
                                b = clamp(b * k / 255);
                            }
                            out[to++] = b;
                            out[to++] = g;
                            out[to++] = r;
                        }
                        out.fill(0, to, row + stride);
                    }
                }, stride));
        }) ?? 0;
    };

    /**
     * A bottom-up DIB section of colour indices, top row first in `indices`,
     * with an RGB triplet table: 1, 4 or 8 bits a pixel, the fewest that hold
     * every entry of the table.
     *
     * @param {number} width @param {number} height
     * @param {Uint8Array} indices @param {Uint8Array | { at: number, length: number }} table
     * @returns {number} the HBITMAP, or 0
     */
    const indexedSectionOf = (width, height, indices, table)=>{
        const entries = Math.min(256, Math.max(1, Math.floor(table.length / 3)));
        const depth = entries <= 2 ? 1 : entries <= 16 ? 4 : 8;
        const stride = ((width * depth + 31) >>> 5) * 4;
        const header = 40 + entries * 4;
        return lend(header + guest.pointerSize, info=>{
            guest.set32s(info, [40, width, height, depth << 16 | 1]);
            guest.set32(info + 32, entries);
            if (table instanceof Uint8Array)
            {
                writeRecords(guest, info + 40, entries * 4, (palette, offset)=>{
                    let at = offset / 4 * 3;
                    for (let i = 0; i < palette.length; i += 4)
                    {
                        palette[i] = table[at + 2];
                        palette[i + 1] = table[at + 1];
                        palette[i + 2] = table[at];
                        palette[i + 3] = 0;
                        at += 3;
                    }
                }, 4);
            }
            else
            {
                for (let i = 0; i < entries; i++)
                {
                    const at = table.at + i * 3;
                    const rgb = guest.u8(at) << 16 | guest.u8(at + 1) << 8 | guest.u8(at + 2);
                    guest.set32(info + 40 + i * 4, rgb);
                }
            }
            return fillSection(info, header, at=>writeRecords(guest, at, stride * height,
                (out, pos)=>{
                    out.fill(0);
                    for (let row = 0; row < out.length; row += stride)
                    {
                        const source = (height - 1 - (pos + row) / stride) * width;
                        for (let x = 0; x < width; x++)
                        {
                            const index = indices[source + x] & ((1 << depth) - 1);
                            const bit = x * depth;
                            out[row + (bit >>> 3)] |= index << (8 - depth - (bit & 7));
                        }
                    }
                }, stride || 1));
        }) ?? 0;
    };

    /**
     * What OleLoadPicture makes of an image's bytes.
     *
     * @param {Uint8Array | PictureBlock} bytes
     * @param {boolean} [owned] The caller gives the picture its standalone bytes.
     * @returns {PictureState | null}  null for bytes no picture is made of
     */
    const fromBytes = (bytes, owned = false)=>{
        const length = bytes instanceof PictureBlock ? bytes.used : bytes.length;
        const view = bytes instanceof PictureBlock ? guestFields(guest, bytes.start, length)
            : new DataView(bytes.buffer, bytes.byteOffset, length);
        if (length >= SAVED_HEADER && view.getUint32(0, true) === SAVED_PICTURE)
        {
            const size = view.getUint32(4, true);
            if (!size)
            {
                return made(PICTYPE.NONE, 0);
            }
            if (bytes instanceof PictureBlock)
            {
                bytes.start += SAVED_HEADER;
                bytes.used = Math.min(size, length - SAVED_HEADER);
                return fromBytes(bytes);
            }
            return fromBytes(bytes.subarray(SAVED_HEADER, SAVED_HEADER + size), owned);
        }
        /** @template T @param {(data: Uint8Array) => T} read @param {number} [limit] */
        const codec = (read, limit = length)=>{
            try
            {
                return bytes instanceof PictureBlock
                    ? withGuestBytes(guest, bytes.start, limit, read) : read(bytes);
            }
            catch (e){
                if (roomDenied(e))
                {
                    throw e;
                }
                return null;
            }
        };
        /** @param {number} offset @param {number} count @param {(at: number) => number} use */
        const body = (offset, count, use)=>bytes instanceof PictureBlock
            ? use(bytes.start + offset) : lend(bytes.subarray(offset, offset + count), use) ?? 0;
        const keep = (/** @type {PictureState | null} */ state)=>{
            if (state)
            {
                state.own = true;
                try
                {
                    if (bytes instanceof PictureBlock)
                    {
                        state.source = bytes;
                    }
                    else if (!guest.run && owned && bytes.buffer instanceof ArrayBuffer
                        && !bytes.byteOffset && bytes.length === bytes.buffer.byteLength)
                    {
                        state.original = bytes;
                    }
                    else if (!guest.run && owned && bytes.buffer instanceof ArrayBuffer
                        && !bytes.byteOffset && 'transferToFixedLength' in bytes.buffer)
                    {
                        const buffer = /** @type {any} */ (bytes.buffer);
                        state.original = new Uint8Array(buffer.transferToFixedLength(bytes.length));
                    }
                    else
                    {
                        state.source = new OwnedBytes(bytes, guest.run);
                        state.original = state.source.result();
                    }
                }
                catch (e){
                    destroy(state);
                    throw e;
                }
            }
            return state;
        };
        if (length >= 54 && view.getUint16(0, true) === 0x4d42)
        {
            // BITMAPFILEHEADER, then the BITMAPINFO and the bits it names.
            const offset = view.getUint32(10, true);
            const width = view.getInt32(18, true);
            const height = Math.abs(view.getInt32(22, true));
            // A DIB section of the file's own format and colours, as Windows
            // keeps a bitmap it reads; a compressed one, which a DIB section
            // cannot hold, is drawn into one compatible with the screen.
            const dib = bytes instanceof PictureBlock ? bytes.start + 14 : bytes.subarray(14);
            const section = dibSectionOf(dib, length - 14, offset - 14);
            if (section !== 0)
            {
                return keep(sized(made(PICTYPE.BITMAP, section), width, height));
            }
            const screen = host.user32('GetDC', [0]) >>> 0;
            const bitmap = body(14, length - 14, info=>host.gdi32('CreateDIBitmap', [
                screen, info, CBM_INIT, info + offset - 14, info, DIB_RGB_COLORS]) >>> 0);
            host.user32('ReleaseDC', [0, screen]);
            return bitmap === 0 ? null : keep(sized(made(PICTYPE.BITMAP, bitmap), width, height));
        }
        if (length >= 2 && view.getUint16(0, true) === 0xd8ff)
        {
            const image = codec(data=>decodeJpeg(data));
            if (!image)
            {
                return null;
            }
            const bitmap = jpegSectionOf(image);
            return bitmap === 0 ? null
                : keep(sized(made(PICTYPE.BITMAP, bitmap), image.width, image.height));
        }
        if (length >= 8 && view.getUint8(0) === 0x89 && codec(isPng, 8))
        {
            const png = codec(data=>readPng(data));
            if (!png)
            {
                return null;
            }
            const bitmap = bitmapOf(png.width, png.height, png.bgra);
            return bitmap === 0 ? null
                : keep(sized(made(PICTYPE.BITMAP, bitmap), png.width, png.height));
        }
        if (length >= 6 && view.getUint8(0) === 0x47 && codec(isGif, 6))
        {
            // An indexed DIB section of the first image, as deep as its colour
            // table needs (1, 4 or 8 bits) and with that table.
            const frame = codec(data=>{
                const [first] = decodeGifIndexed(data, true).frames;
                if (!first)
                {
                    return null;
                }
                // GIF tables may borrow the encoded file. Keep their guest
                // address, never the temporary codec placement.
                const { width, height, indices, table } = first;
                return { width, height, indices,
                    table: bytes instanceof PictureBlock && table.buffer === data.buffer
                        ? { at: bytes.start + table.byteOffset - data.byteOffset,
                            length: table.length } : table };
            });
            if (!frame)
            {
                return null;
            }
            const section = indexedSectionOf(frame.width, frame.height, frame.indices, frame.table);
            return section === 0 ? null
                : keep(sized(made(PICTYPE.BITMAP, section), frame.width, frame.height));
        }
        if (length >= 22 && view.getUint16(0, true) === 0 && view.getUint16(2, true) === 1
            && view.getUint16(4, true) >= 1)
        {
            // ICONDIR, then the first ICONDIRENTRY: the image's size and where it is.
            const size = view.getUint32(14, true);
            const at = view.getUint32(18, true);
            if (at + size > length)
            {
                return null;
            }
            const icon = body(at, size, image=>host.user32('CreateIconFromResourceEx',
                [image, size, 1, 0x00030000, 0, 0, 0]) >>> 0);
            return icon === 0 ? null : keep(iconPicture(icon));
        }
        if (length >= PLACEABLE_HEADER && view.getUint32(0, true) === PLACEABLE_KEY)
        {
            // The placeable header's bounding box, in its own units an inch.
            const box = [6, 8, 10, 12].map(at=>view.getInt16(at, true));
            const unitsPerInch = view.getUint16(14, true) || 1440;
            const count = length - PLACEABLE_HEADER;
            const metafile = body(PLACEABLE_HEADER, count,
                at=>host.gdi32('SetMetaFileBitsEx', [count, at]) >>> 0);
            if (metafile === 0)
            {
                return null;
            }
            const state = made(PICTYPE.METAFILE, metafile);
            state.width = Math.round((box[2] - box[0]) * HIMETRIC_PER_INCH / unitsPerInch);
            state.height = Math.round((box[3] - box[1]) * HIMETRIC_PER_INCH / unitsPerInch);
            return keep(state);
        }
        if (length >= 44 && view.getUint32(0, true) === 1
            && view.getUint32(40, true) === 0x464d4520)
        {
            const metafile = body(0, length,
                at=>host.gdi32('SetEnhMetaFileBits', [length, at]) >>> 0);
            if (metafile === 0)
            {
                return null;
            }
            const state = made(PICTYPE.ENHMETAFILE, metafile);
            const size = enhancedSize(metafile);
            state.width = size.width;
            state.height = size.height;
            return keep(state);
        }
        return null;
    };

    /**
     * Everything a stream has from its position, up to `limit` bytes,
     * through its own Read.
     *
     * @param {number} stream @param {number} limit @param {unknown} thread
     * @param {PictureBlock} file
     * @returns {Promise<boolean>}
     */
    const readStream = async(stream, limit, thread, file)=>{
        const read = guest.method(stream, STREAM_READ);
        while (file.used < limit)
        {
            const wanted = Math.min(file.capacity - file.used || READ_PIECE,
                READ_PIECE, limit - file.used);
            if (!file.reserve(file.used + wanted))
            {
                return false;
            }
            guest.set32(file.base, 0);
            const hr = (await host.call(read, [stream, file.start + file.used, wanted, file.base],
                thread)) | 0;
            const count = hr < 0 ? 0 : Math.min(guest.u32(file.base), wanted);
            file.used += count;
            if (hr < 0 || count < wanted)
            {
                break;
            }
        }
        return true;
    };

    /**
     * The image a stream holds from where it stands. A picture IPersistStream
     * saved starts with a header - "lt" and the size of what follows - and
     * that size, not the caller's, says how much is the picture; headers one
     * after another are read past to the last, and one that says nothing
     * follows is an empty picture. Bytes with no header are the image, the
     * caller's size of them.
     *
     * @param {number} stream @param {number} limit @param {unknown} thread
     * @param {boolean} [report]
     * @returns {Promise<PictureState | null | typeof INVALID_PICTURE>}
     */
    const readPicture = async(stream, limit, thread, report = false)=>{
        const file = new PictureBlock(host);
        let size = limit;
        let state = null;
        try
        {
            if (!file.reserve(size > READ_PIECE ? 4096 : size))
            {
                return null;
            }
            for (;;)
            {
                if (!await readStream(stream, Math.min(SAVED_HEADER, size), thread, file))
                {
                    return null;
                }
                if (file.used !== SAVED_HEADER || guest.u32(file.start) !== SAVED_PICTURE)
                {
                    break;
                }
                size = guest.u32(file.start + 4);
                if (size === 0)
                {
                    return made(PICTYPE.NONE, 0);
                }
                file.used = 0;
            }
            if (size > file.used && !await readStream(stream, size, thread, file))
            {
                return null;
            }
            file.finish();
            state = fromBytes(file);
            if (!state && report)
            {
                let head = '';
                for (let i = 0; i < Math.min(file.used, 4); i++)
                {
                    head += (i ? ' ' : '') + guest.u8(file.start + i).toString(16).padStart(2, '0');
                }
                host.divergence?.('OleLoadPicture', `${file.used} bytes that begin ${head}`
                    + ' make no picture here (BMP, JPEG, PNG, GIF, ICO, WMF and EMF'
                    + ' are read)', 'loss');
            }
            return state ?? INVALID_PICTURE;
        }
        catch (e){
            if (roomDenied(e))
            {
                return null;
            }
            throw e;
        }
        finally
        {
            if (state?.source !== file)
            {
                file.dispose();
            }
        }
    };

    return {
        /**
         * OleCreatePictureIndirect's work: the picture over a PICTDESC (NULL for
         * an uninitialised one), published as `iid` into `out`.
         *
         * @param {number} desc @param {string} iid @param {boolean} own @param {number} out
         * @returns {number} the HRESULT
         */
        create(desc, iid, own, out){
            if (out === 0)
            {
                return E_POINTER;
            }
            guest.setPtr(out, 0);
            if (desc !== 0 && guest.u32(desc) < PICTDESC_LEAST)
            {
                return E_INVALIDARG;
            }
            const state = fromDescription(desc);
            if (!state)
            {
                return E_UNEXPECTED;
            }
            state.own = own;
            return publish(state, iid, out);
        },

        /**
         * The volume has read directly into the final guest allocation.
         * @param {number} base @param {number} length @param {string} iid @param {number} out
         */
        fromHeap(base, length, iid, out){
            const file = new PictureBlock(host, base, length);
            let state;
            try
            {
                guest.setPtr(out, 0);
                state = fromBytes(file);
                return state ? publish(state, iid, out) : CTL_E_INVALIDPICTURE;
            }
            catch (e){
                if (roomDenied(e))
                {
                    return E_OUTOFMEMORY;
                }
                throw e;
            }
            finally
            {
                if (!(state?.source === file) && file.base)
                {
                    file.dispose();
                }
            }
        },

        /**
         * The picture a file's bytes make, saved headers read past as from a
         * stream (OleLoadPicturePath's work once the file is read).
         *
         * @param {Uint8Array} bytes @param {string} iid @param {number} out
         * @param {boolean} [owned] The caller gives the picture its own read.
         * @returns {number} the HRESULT
         */
        fromFile(bytes, iid, out, owned = false){
            if (out === 0)
            {
                return E_POINTER;
            }
            guest.setPtr(out, 0);
            let image = bytes;
            while (image.length >= SAVED_HEADER && new DataView(image.buffer, image.byteOffset, 8)
                .getUint32(0, true) === SAVED_PICTURE)
            {
                const size = new DataView(image.buffer, image.byteOffset, 8).getUint32(4, true);
                if (size === 0)
                {
                    return publish(made(PICTYPE.NONE, 0), iid, out);
                }
                image = image.subarray(SAVED_HEADER, SAVED_HEADER + size);
            }
            const state = fromBytes(image, owned);
            return state ? publish(state, iid, out) : CTL_E_INVALIDPICTURE;
        },

        /**
         * OleLoadPicture's work: the picture a stream's image makes, read from
         * its position, `size` bytes of it or what it has when that is 0.
         *
         * @param {number} stream @param {number} size @param {string} iid @param {number} out
         * @returns {number | Promise<number>} the HRESULT
         */
        load(stream, size, iid, out){
            if (out === 0)
            {
                return E_POINTER;
            }
            guest.setPtr(out, 0);
            if (stream === 0)
            {
                return E_POINTER;
            }
            const limit = (size | 0) > 0 ? size | 0 : MOST_BYTES;
            return readPicture(stream, limit, host.callerThread(), true).then(state=>
                !state ? E_OUTOFMEMORY : state === INVALID_PICTURE ? CTL_E_INVALIDPICTURE
                    : publish(state, iid, out));
        },
    };
}
