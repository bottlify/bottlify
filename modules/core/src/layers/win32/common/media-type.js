/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * AM_MEDIA_TYPE (DMO_MEDIA_TYPE is the same) as strmif.h declares it, and
 * what DirectShow and the DMOs do with one: read it, write it, copy it with
 * its format block, free that block. One declaration and one copy for quartz
 * and msdmo alike, at the process's width: pUnk and pbFormat are pointers.
 */

import { GUID, RECT, struct } from '../../../system/layout.js';
import { BITMAPINFOHEADER_LAYOUT } from '../gdi32/structs.js';

const EMPTY = new Uint8Array(0);

export const AM_MEDIA_TYPE = struct([['majortype', GUID], ['subtype', GUID],
    ['bFixedSizeSamples', 'u32'], ['bTemporalCompression', 'u32'], ['lSampleSize', 'u32'],
    ['formattype', GUID], ['pUnk', 'ptr'], ['cbFormat', 'u32'], ['pbFormat', 'ptr']]);

/** VIDEOINFOHEADER, FORMAT_VideoInfo's block: no pointers, one layout at either width. */
export const VIDEOINFOHEADER = struct([['rcSource', RECT], ['rcTarget', RECT],
    ['dwBitRate', 'u32'], ['dwBitErrorRate', 'u32'], ['AvgTimePerFrame', 'i64'],
    ['bmiHeader', BITMAPINFOHEADER_LAYOUT]]).at(4);

/**
 * @typedef {Object} MediaType
 * @property {string} major
 * @property {string} sub
 * @property {boolean} fixed      bFixedSizeSamples
 * @property {boolean} temporal   bTemporalCompression
 * @property {number} sampleSize  lSampleSize
 * @property {string} formatType
 * @property {Uint8Array} format  The format block, empty for none.
 */

/**
 * @param {import('./guest.js').Guest} guest
 * @param {{ allocate: (bytes: number) => number, free: (address: number) => unknown }} heap
 *     the task memory format blocks come from, as CoTaskMemAlloc's
 */
export function mediaTypes(guest, heap){
    const T = AM_MEDIA_TYPE.at(guest.pointerSize);
    return {
        SIZE: T.SIZE,

        /**
         * A caller retaining the task allocation already owns its format.
         * @param {number} at @param {boolean} [withFormat] @returns {MediaType}
         */
        read(at, withFormat = true){
            const bytes = guest.u32(at + T.cbFormat);
            const format = guest.ptr(at + T.pbFormat);
            return {
                major: guest.guid(at + T.majortype), sub: guest.guid(at + T.subtype),
                fixed: guest.u32(at + T.bFixedSizeSamples) !== 0,
                temporal: guest.u32(at + T.bTemporalCompression) !== 0,
                sampleSize: guest.u32(at + T.lSampleSize),
                formatType: guest.guid(at + T.formattype),
                // A copy: the media type keeps its format block past the call.
                format: withFormat && bytes && format ? guest.snapshot(format, bytes) : EMPTY,
            };
        },

        /**
         * `type` into the AM_MEDIA_TYPE at `at`, its format block in task memory
         * the caller frees, as CopyMediaType fills one: false for no memory.
         *
         * @param {number} at @param {MediaType} type
         */
        write(at, type){
            guest.fill(at, 0, T.SIZE);
            guest.setGuid(at + T.majortype, type.major);
            guest.setGuid(at + T.subtype, type.sub);
            guest.set32(at + T.bFixedSizeSamples, type.fixed ? 1 : 0);
            guest.set32(at + T.bTemporalCompression, type.temporal ? 1 : 0);
            guest.set32(at + T.lSampleSize, type.sampleSize);
            guest.setGuid(at + T.formattype, type.formatType);
            if (type.format.length > 0)
            {
                const block = heap.allocate(type.format.length);
                if (!block)
                {
                    return false;
                }
                guest.setBytes(block, type.format);
                guest.set32(at + T.cbFormat, type.format.length);
                guest.setPtr(at + T.pbFormat, block);
            }
            return true;
        },

        /**
         * The AM_MEDIA_TYPE at `from` into `to`, its format block a copy of its
         * own: false for no memory, `to` then untouched.
         *
         * @param {number} to @param {number} from
         */
        copy(to, from){
            const bytes = guest.u32(from + T.cbFormat);
            const format = guest.ptr(from + T.pbFormat);
            let block = 0;
            if (bytes > 0 && format !== 0)
            {
                block = heap.allocate(bytes);
                if (!block)
                {
                    return false;
                }
                guest.copy(block, format, bytes);
            }
            guest.copy(to, from, T.SIZE);
            guest.set32(to + T.cbFormat, block ? bytes : 0);
            guest.setPtr(to + T.pbFormat, block);
            return true;
        },

        /**
         * A format block of `bytes` for the type at `at`, as MoInitMediaType
         * gives one: false for no memory; none for 0 bytes.
         *
         * @param {number} at @param {number} bytes
         */
        reserve(at, bytes){
            if (bytes === 0)
            {
                return true;
            }
            const block = heap.allocate(bytes);
            if (!block)
            {
                return false;
            }
            guest.set32(at + T.cbFormat, bytes);
            guest.setPtr(at + T.pbFormat, block);
            return true;
        },

        /** The format block of the type at `at` given back, its size and pointer 0. @param {number} at */
        freeFormat(at){
            const format = guest.ptr(at + T.pbFormat);
            if (format !== 0)
            {
                heap.free(format);
            }
            guest.set32(at + T.cbFormat, 0);
            guest.setPtr(at + T.pbFormat, 0);
        },
    };
}
