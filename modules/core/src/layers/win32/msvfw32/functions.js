/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * msvfw32 — Video for Windows: the installable-compressor manager (ICM,
 * `icm.js`) with the codecs Windows installs (`codecs.js`), DrawDib, which
 * draws a frame - decompressed first when it needs to be - on a DC, and the
 * MCIWnd window class that plays a clip through MCI.
 *
 * There is no MCI video device, so an MCIWnd is never made: creation answers
 * NULL, the documented failure, which a program that plays a film through
 * MCIWnd takes as "no film to play".
 */

import { createIcm } from './icm.js';
import { BI_RGB, BI_BITFIELDS, HEADER_SIZE, ICM_DECOMPRESS, ICM_DECOMPRESS_BEGIN, ICM_COMPRESS,
    readHeader, strideOf, ICERR_OK } from './codecs.js';
import { ICMODE_DECOMPRESS } from './icm.js';
import { wholeAddress } from '../common/pointers.js';
import { BITMAPINFOHEADER as B } from '../gdi32/structs.js';
import { ICCOMPRESS, ICDECOMPRESS } from './structs.js';
import { fieldsOf } from '../../../system/layout.js';

export { ICINFO_SIZE } from './codecs.js';

const DIB_RGB_COLORS = 0;
const SRCCOPY = 0x00cc0020;
/** The first HDRAWDIB handed out. */
const FIRST_DRAWDIB = 0x3000;

/**
 * @typedef {import('./icm.js').IcmHost & {
 *     stretchDIBits?: (args: number[]) => number,
 * }} MsvfwHost
 */

/**
 * @param {MsvfwHost} host
 */
export function createMsvfwFunctions(host){
    const icm = createIcm(host);
    const { guest } = host;
    const D = ICDECOMPRESS.at(guest.pointerSize);
    const C = ICCOMPRESS.at(guest.pointerSize);

    /**
     * ICM_DECOMPRESS sent with its arguments as an ICDECOMPRESS.
     *
     * @param {number} hic @param {number[]} fields  dwFlags, lpbiInput, lpInput, lpbiOutput,
     *     lpOutput
     */
    const decompress = async(hic, [flags, format, data, out, bits])=>{
        const call = host.allocate(D.SIZE);
        guest.fill(call, 0, D.SIZE);
        guest.set32(call + D.dwFlags, flags);
        guest.setPtr(call + D.lpbiInput, wholeAddress(format));
        guest.setPtr(call + D.lpInput, wholeAddress(data));
        guest.setPtr(call + D.lpbiOutput, wholeAddress(out));
        guest.setPtr(call + D.lpOutput, wholeAddress(bits));
        const answer = await icm.send(hic, ICM_DECOMPRESS, call, D.SIZE);
        host.free(call);
        return answer;
    };
    /** @type {Map<number, { hic: number, format: number, bits: number, bitsSize: number }>} */
    const drawdibs = new Map();
    let nextDrawdib = FIRST_DRAWDIB;

    /**
     * Decompresses one frame into a 32-bit DIB of the frame's size, which
     * DrawDib keeps and draws from: the codec located for the stream once,
     * the buffer made once for its size.
     *
     * @param {{ hic: number, format: number, bits: number, bitsSize: number }} state
     * @param {number} info @param {number} data
     * @param {import('./codecs.js').Header} header
     */
    const decompressFor = async(state, info, data, header)=>{
        const size = strideOf(header.width, 32) * Math.abs(header.height);
        if (!state.format)
        {
            state.format = host.allocate(HEADER_SIZE);
        }
        guest.fill(state.format, 0, HEADER_SIZE);
        guest.set32(state.format + B.biSize, HEADER_SIZE);
        guest.set32(state.format + B.biWidth, header.width);
        guest.set32(state.format + B.biHeight, Math.abs(header.height));
        guest.set16(state.format + B.biPlanes, 1);
        guest.set16(state.format + B.biBitCount, 32);
        guest.set32(state.format + B.biSizeImage, size);
        if (state.bitsSize < size)
        {
            if (state.bits)
            {
                host.free(state.bits);
            }
            state.bits = host.allocate(size);
            state.bitsSize = size;
        }
        if (!state.hic)
        {
            state.hic = await icm.icLocate(0x63646976, 0, info, state.format, ICMODE_DECOMPRESS);
            if (!state.hic || await icm.send(state.hic, ICM_DECOMPRESS_BEGIN, info,
                state.format) !== ICERR_OK)
            {
                return false;
            }
        }
        return await decompress(state.hic, [0, info, data, state.format, state.bits]) === ICERR_OK;
    };

    return {
        ICInfo: { sig: 'BOOL ICInfo(DWORD fccType, DWORD fccHandler, ICINFO *lpicinfo)',
            handler: (/** @type {number[]} */ [type, handler, info])=>
                icm.icInfo(type, handler, info) },

        ICInstall: { sig: 'BOOL ICInstall(DWORD fccType, DWORD fccHandler, LPARAM lParam, '
                         + 'LPSTR szDesc, UINT wFlags)',
        handler: (/** @type {number[]} */ [type, handler, param, ,
            flags])=>
            icm.install(type, handler, param, flags) },

        ICRemove: { sig: 'BOOL ICRemove(DWORD fccType, DWORD fccHandler, UINT wFlags)',
            handler: (/** @type {number[]} */ [type, handler])=>
                icm.remove(type, handler) },

        ICOpen: { sig: 'HIC ICOpen(DWORD fccType, DWORD fccHandler, UINT wMode)',
            handler: (/** @type {number[]} */ [type, handler, mode])=>
                icm.icOpen(type, handler, mode) },

        /**
         * HIC ICOpenFunction(DWORD fccType, DWORD fccHandler, UINT wMode, FARPROC lpfnHandler):
         * the function installed for the pair, then opened.
         */
        ICOpenFunction: { sig: 'HIC ICOpenFunction(DWORD fccType, DWORD fccHandler, UINT wMode, '
                              + 'FARPROC lpfnHandler)',
        handler: (/** @type {number[]} */ [type, handler, mode,
            proc])=>{
            icm.install(type, handler, proc, 1);
            return icm.icOpen(type, handler, mode);
        } },

        /** ICERR_BADHANDLE for a handle never given out. */
        ICClose: { sig: 'LRESULT ICClose(HIC hic)',
            handler: (/** @type {number[]} */ [hic = 0])=>
                Promise.resolve(icm.close(hic)).then(answer=>answer >>> 0) },

        ICSendMessage: { sig: 'LRESULT ICSendMessage(HIC hic, UINT msg, DWORD_PTR dw1, '
                             + 'DWORD_PTR dw2)',
        handler: (/** @type {number[]} */ [hic, message, first,
            second])=>
            icm.send(hic, message, first, second).then(answer=>answer >>> 0) },

        /** The bytes written. */
        ICGetInfo: { sig: 'LRESULT ICGetInfo(HIC hic, ICINFO *picinfo, DWORD cb)',
            handler: (/** @type {number[]} */ [hic, info, size])=>
                icm.icGetInfo(hic, info, size) },

        ICLocate: { sig: 'HIC ICLocate(DWORD fccType, DWORD fccHandler, BITMAPINFOHEADER *in, '
                        + 'BITMAPINFOHEADER *out, WORD wFlags)',
        handler: (/** @type {number[]} */ [type, handler, input, output,
            mode])=>
            icm.icLocate(type, handler, input, output, mode & 0xffff) },

        ICGetDisplayFormat: { sig: 'HIC ICGetDisplayFormat(HIC hic, BITMAPINFOHEADER *in, '
                                  + 'BITMAPINFOHEADER *out, int BitDepth, int dx, int dy)',
        handler: (/** @type {number[]} */ [hic, input, output, depth, width, height])=>
            icm.icGetDisplayFormat(hic, input, output, depth, width, height) },

        /**
         * ICM_DECOMPRESS with its arguments as an
         * ICDECOMPRESS. A VFWAPIV function, cdecl.
         */
        ICDecompress: { sig: 'DWORD ICDecompress(HIC hic, DWORD dwFlags, '
                            + 'BITMAPINFOHEADER *lpbiFormat, LPVOID lpData, '
                            + 'BITMAPINFOHEADER *lpbi, LPVOID lpBits)',
        convention: 'cdecl', handler: async(/** @type {number[]} */ [hic, ...fields])=>
            await decompress(hic, fields) >>> 0 },

        /** ICM_COMPRESS with its arguments as an ICCOMPRESS. cdecl. */
        ICCompress: { sig: 'DWORD ICCompress(HIC hic, DWORD dwFlags, '
                          + 'BITMAPINFOHEADER *lpbiOutput, LPVOID lpData, '
                          + 'BITMAPINFOHEADER *lpbiInput, LPVOID lpBits, DWORD *lpckid, '
                          + 'DWORD *lpdwFlags, LONG lFrameNum, DWORD dwFrameSize, '
                          + 'DWORD dwQuality, BITMAPINFOHEADER *lpbiPrev, LPVOID lpPrev)',
        convention: 'cdecl', handler: async(/** @type {number[]} */ [hic, ...values])=>{
            const call = host.allocate(C.SIZE);
            guest.fill(call, 0, C.SIZE);
            // The arguments in the record's order, each at its width.
            fieldsOf(C).forEach(({ name, kind }, i)=>(kind === 'ptr'
                ? guest.setPtr(call + C[name], wholeAddress(values[i]))
                : guest.set32(call + C[name], values[i])));
            const answer = await icm.send(hic, ICM_COMPRESS, call, C.SIZE);
            host.free(call);
            return answer >>> 0;
        } },

        ICSeqCompressFrameStart: { sig: 'BOOL ICSeqCompressFrameStart(PCOMPVARS pc, '
                                       + 'LPBITMAPINFO lpbiIn)',
        handler: (/** @type {number[]} */ [pc, info])=>
            icm.seqStart(pc, info) },

        ICSeqCompressFrame: { sig: 'LPVOID ICSeqCompressFrame(PCOMPVARS pc, UINT uiFlags, '
                                  + 'LPVOID lpBits, BOOL *pfKey, LONG *plSize)',
        handler: (/** @type {number[]} */ [pc, , bits, key,
            size])=>
            icm.seqFrame(pc, bits, key, size) },

        ICSeqCompressFrameEnd: { sig: 'void ICSeqCompressFrameEnd(PCOMPVARS pc)',
            handler: (/** @type {number[]} */ [pc])=>
                icm.seqEnd(pc).then(()=>0) },

        ICCompressorFree: { sig: 'void ICCompressorFree(PCOMPVARS pc)',
            handler: (/** @type {number[]} */ [pc])=>
                icm.compressorFree(pc).then(()=>0) },

        DrawDibOpen: { sig: 'HDRAWDIB DrawDibOpen(void)',
            handler: ()=>{
                const handle = nextDrawdib;
                nextDrawdib += 4;
                drawdibs.set(handle, { hic: 0, format: 0, bits: 0, bitsSize: 0 });
                return handle;
            } },

        /** Closes its codec and frees its frame. */
        DrawDibClose: { sig: 'BOOL DrawDibClose(HDRAWDIB hdd)',
            handler: async(/** @type {number[]} */ [handle])=>{
                const state = drawdibs.get(handle >>> 0);
                if (!state)
                {
                    return 0;
                }
                drawdibs.delete(handle >>> 0);
                if (state.hic)
                {
                    await icm.close(state.hic);
                }
                if (state.format)
                {
                    host.free(state.format);
                }
                if (state.bits)
                {
                    host.free(state.bits);
                }
                return 1;
            } },

        /**
         * A frame of a positive size is drawn by StretchDIBits, decompressed
         * through the ICM first when it is compressed; a destination size of -1
         * is the source's. A negative width or height, or none, is refused: the
         * frame's rows run from the bottom, as a DIB's do.
         */
        DrawDibDraw: { sig: 'BOOL DrawDibDraw(HDRAWDIB hdd, HDC hdc, int xDst, int yDst, '
                           + 'int dxDst, int dyDst, BITMAPINFOHEADER *lpbi, LPVOID lpBits, '
                           + 'int xSrc, int ySrc, int dxSrc, int dySrc, UINT wFlags)',
        handler: async(/** @type {number[]} */ args)=>{
            const [handle, dc, xDst, yDst, dxDst, dyDst, info, data, xSrc, ySrc, dxSrc,
                dySrc] = args;
            const state = drawdibs.get(handle >>> 0);
            const header = readHeader(guest, info);
            if (!state || !header || header.width <= 0 || header.height <= 0 || !host.stretchDIBits)
            {
                return 0;
            }
            let format = wholeAddress(info);
            let bits = wholeAddress(data);
            if (header.compression !== BI_RGB && header.compression !== BI_BITFIELDS)
            {
                if (!await decompressFor(state, info, data, header))
                {
                    return 0;
                }
                format = state.format;
                bits = state.bits;
            }
            const width = (dxDst | 0) < 0 ? dxSrc | 0 : dxDst | 0;
            const height = (dyDst | 0) < 0 ? dySrc | 0 : dyDst | 0;
            const drawn = host.stretchDIBits([dc, xDst, yDst, width, height, xSrc, ySrc, dxSrc,
                dySrc,
                bits, format, DIB_RGB_COLORS, SRCCOPY]);
            return drawn !== 0 ? 1 : 0;
        } },

        /** The format is read at each DrawDibDraw; nothing to set up. */
        DrawDibBegin: { sig: 'BOOL DrawDibBegin(HDRAWDIB hdd, HDC hdc, int dxDest, int dyDest, '
                + 'LPBITMAPINFOHEADER lpbi, int dxSrc, int dySrc, UINT wFlags)',
        handler: (/** @type {number[]} */ [handle])=>
            (drawdibs.has(handle >>> 0) ? 1 : 0) },
        DrawDibEnd: { sig: 'BOOL DrawDibEnd(HDRAWDIB hdd)',
            handler: (/** @type {number[]} */ [handle])=>
                (drawdibs.has(handle >>> 0) ? 1 : 0) },
        DrawDibStart: { sig: 'BOOL DrawDibStart(HDRAWDIB hdd, DWORD rate)',
            handler: (/** @type {number[]} */ [handle])=>
                (drawdibs.has(handle >>> 0) ? 1 : 0) },
        DrawDibStop: { sig: 'BOOL DrawDibStop(HDRAWDIB hdd)',
            handler: (/** @type {number[]} */ [handle])=>
                (drawdibs.has(handle >>> 0) ? 1 : 0) },
        /**
         * The
         * colours that changed in the system palette - none, the display is
         * true colour.
         */
        DrawDibRealize: {
            sig: 'UINT DrawDibRealize(HDRAWDIB hdd, HDC hdc, BOOL fBackground)',
            handler: ()=>0,
        },
        /** A true-colour display takes any. */
        DrawDibSetPalette: { sig: 'BOOL DrawDibSetPalette(HDRAWDIB hdd, HPALETTE hpal)',
            handler: (/** @type {number[]} */ [handle])=>
                (drawdibs.has(handle >>> 0) ? 1 : 0) },
        /** None, on a true-colour display. */
        DrawDibGetPalette: { sig: 'HPALETTE DrawDibGetPalette(HDRAWDIB hdd)', handler: ()=>0 },

        /**
         * Zero when the window cannot be made; there is no MCI video device
         * to open the clip on.
         */
        MCIWndCreateA: {
            sig: 'HWND MCIWndCreateA(HWND hwndParent, HINSTANCE hInstance, '
                + 'DWORD dwStyle, LPCSTR szFile)',
            handler: ()=>0,
        },
        MCIWndCreateW: {
            sig: 'HWND MCIWndCreateW(HWND hwndParent, HINSTANCE hInstance, '
                + 'DWORD dwStyle, LPCSTR szFile)',
            handler: ()=>0,
        },

        /**
         * The class is not provided, and saying so keeps a caller from making
         * a window of a class that does not exist.
         */
        MCIWndRegisterClass: { sig: 'BOOL MCIWndRegisterClass(void)', handler: ()=>0 },
    };
}
