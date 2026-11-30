/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */


/**
 * avifil32 — the AVIFile library: reading and writing AVI files through the
 * file and stream handlers COM registers for them.
 *
 * This machine registers no AVI file handler, so no file is ever opened or
 * created: AVIFileOpen answers AVIERR_FILEOPEN with its out pointer cleared,
 * and the calls on a file or stream a caller can never hold answer as for a
 * handle that is not one. A program linked against the library at load time
 * (to record its own play as a film, say) only needs it present and failing
 * so.
 */

import { signed } from '../../../system/signature.js';

/** MAKE_AVIERR(n): SEVERITY_ERROR, FACILITY_ITF, 0x4000 + n. */
const avierr = (/** @type {number} */ n)=>(0x80044000 + n) >>> 0;
export const AVIERR_UNSUPPORTED = avierr(101);
export const AVIERR_BADHANDLE = avierr(108);
export const AVIERR_FILEOPEN = avierr(111);

/**
 * @typedef {Object} AvifilHost
 * @property {import('../common/guest.js').Guest} guest
 */

/**
 * @param {AvifilHost} host
 */
export function createAvifilFunctions(host){
    /** An interface out made NULL. @param {number} at */
    const clear = at=>{
        if (at !== 0)
            host.guest.setPtr(at, 0);
    };
    /** A LONG count out made 0. @param {number} at */
    const none = at=>{
        if (at !== 0)
            host.guest.set32(at, 0);
    };
    /** HRESULT AVIFileOpen(PAVIFILE *ppfile, LPCSTR szFile, UINT uMode, LPCLSID lpHandler) */
    const open = { argBytes: 16, handler: (/** @type {number[]} */ [out])=>{
        clear(out);
        return AVIERR_FILEOPEN;
    } };
    /** HRESULT AVIFileCreateStream(PAVIFILE pfile, PAVISTREAM *ppavi, AVISTREAMINFO *psi) */
    const createStream = { argBytes: 12, handler: (/** @type {number[]} */ [, out])=>{
        clear(out);
        return AVIERR_BADHANDLE;
    } };
    return {
        /** Nothing to load or unload. */
        AVIFileInit: { sig: 'void AVIFileInit(void)', handler: ()=>0 },
        AVIFileExit: { argBytes: 0, handler: ()=>0 },

        AVIFileOpenA: signed(
            'HRESULT AVIFileOpenA(PAVIFILE *ppfile, LPCSTR szFile, '
                + 'UINT uMode, LPCLSID lpHandler)',
            open),
        AVIFileOpenW: signed(
            'HRESULT AVIFileOpenW(PAVIFILE *ppfile, LPCSTR szFile, '
                + 'UINT uMode, LPCLSID lpHandler)',
            open),
        AVIFileCreateStreamA: signed(
            'HRESULT AVIFileCreateStreamA(PAVIFILE pfile, '
                + 'PAVISTREAM *ppavi, AVISTREAMINFO *psi)',
            createStream),
        AVIFileCreateStreamW: signed(
            'HRESULT AVIFileCreateStreamW(PAVIFILE pfile, '
                + 'PAVISTREAM *ppavi, AVISTREAMINFO *psi)',
            createStream),

        /** The remaining reference count; nothing is held, so zero. */
        AVIFileRelease: { sig: 'ULONG AVIFileRelease(PAVIFILE pfile)', handler: ()=>0 },
        AVIStreamRelease: { argBytes: 4, handler: ()=>0 },

        /** No stream exists to write to; the counts written are zero. */
        AVIStreamWrite: { sig: 'HRESULT AVIStreamWrite(PAVISTREAM pavi, LONG lStart, '
                              + 'LONG lSamples, LPVOID lpBuffer, LONG cbBuffer, DWORD dwFlags, '
                              + 'LONG *plSampWritten, LONG *plBytesWritten)',
        handler: (/** @type {number[]} */ args)=>{
            none(args[6]);
            none(args[7]);
            return AVIERR_BADHANDLE;
        } },

        AVIFileGetStream: { sig: 'HRESULT AVIFileGetStream(PAVIFILE pfile, PAVISTREAM *ppavi, '
                                + 'DWORD fccType, LONG lParam)',
        handler: (/** @type {number[]} */ [, out])=>{
            clear(out);
            return AVIERR_BADHANDLE;
        } },
        /** HRESULT AVIFileInfoA(PAVIFILE pfile, AVIFILEINFOA *pfi, LONG lSize), */
        AVIFileInfoA: {
            sig: 'HRESULT AVIFileInfoA(PAVIFILE pfile, AVIFILEINFOA *pfi, LONG lSize)',
            handler: ()=>AVIERR_BADHANDLE,
        },
        AVIStreamInfoA: {
            sig: 'HRESULT AVIStreamInfoA(PAVISTREAM pavi, AVISTREAMINFOA *psi, '
                + 'LONG lSize)',
            handler: ()=>AVIERR_BADHANDLE,
        },

        AVIStreamRead: { sig: 'HRESULT AVIStreamRead(PAVISTREAM pavi, LONG lStart, '
                             + 'LONG lSamples, LPVOID lpBuffer, LONG cbBuffer, LONG *plBytes, '
                             + 'LONG *plSamples)',
        handler: (/** @type {number[]} */ args)=>{
            none(args[5]);
            none(args[6]);
            return AVIERR_BADHANDLE;
        } },
        AVIStreamReadFormat: {
            sig: 'HRESULT AVIStreamReadFormat(PAVISTREAM pavi, LONG lPos, '
                + 'LPVOID lpFormat, LONG *lpcbFormat)',
            handler: ()=>AVIERR_BADHANDLE,
        },

        /** -1 is the documented answer when the stream cannot say. */
        AVIStreamStart: { sig: 'LONG AVIStreamStart(PAVISTREAM pavi)', handler: ()=>-1 },
        AVIStreamLength: { argBytes: 4, handler: ()=>-1 },

        /**
         * PGETFRAME AVIStreamGetFrameOpen(PAVISTREAM pavi, LPBITMAPINFOHEADER lpbiWanted),
         * LPVOID AVIStreamGetFrame(PGETFRAME pg, LONG lPos),
         * No decompressor to open one with: NULL, and NULL is not a frame object.
         */
        AVIStreamGetFrameOpen: {
            sig: 'PGETFRAME AVIStreamGetFrameOpen(PAVISTREAM pavi, '
                + 'LPBITMAPINFOHEADER lpbiWanted)',
            handler: ()=>0,
        },
        AVIStreamGetFrame: {
            sig: 'LPVOID AVIStreamGetFrame(PGETFRAME pg, LONG lPos)',
            handler: ()=>0,
        },
        AVIStreamGetFrameClose: {
            sig: 'HRESULT AVIStreamGetFrameClose(PGETFRAME pg)',
            handler: ()=>AVIERR_BADHANDLE,
        },

        /** FALSE, as when the person cancels the dialog: there is nothing to choose from. */
        AVISaveOptions: {
            sig: 'BOOL AVISaveOptions(HWND hwnd, UINT uiFlags, int nStreams, '
                + 'PAVISTREAM *ppavi, LPAVICOMPRESSOPTIONS *plpOptions)',
            handler: ()=>0,
        },

        AVIStreamSetFormat: {
            sig: 'HRESULT AVIStreamSetFormat(PAVISTREAM pavi, LONG lPos, '
                + 'LPVOID lpFormat, LONG cbFormat)',
            handler: ()=>AVIERR_BADHANDLE,
        },

        /** There are no compressors to make one with. */
        AVIMakeCompressedStream: {
            sig: 'HRESULT AVIMakeCompressedStream(PAVISTREAM *ppsCompressed, '
            + 'PAVISTREAM psSource, AVICOMPRESSOPTIONS *lpOptions, CLSID *pclsidHandler)',
            handler: (/** @type {number[]} */ [out])=>{
                clear(out);
                return AVIERR_UNSUPPORTED;
            },
        },
    };
}
