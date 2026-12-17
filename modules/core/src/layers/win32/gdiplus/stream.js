/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { writeRecords } from '../../../system/records.js';
/**
 * A program's IStream, read and written through its own vtable: GDI+ loads
 * an image from where the stream stands and saves one there, as Windows'
 * does (IStream::Read is slot 3, Write 4).
 */

import { withGuestBytes } from '../common/guest.js';
import { readToEnd } from '../common/stream-read.js';

/** How much one IStream::Read asks for. */
const CHUNK = 0x10000;

/**
 * @typedef {Object} StreamHost
 * @property {(entry: number, args: number[]) => Promise<number>} callGuest
 * @property {(bytes: number) => number} allocate  zero when none is left
 * @property {(address: number) => void} free
 * @property {import('../common/guest.js').Guest} guest
 */

/** @param {StreamHost} host */
export function createGuestStreams(host){
    const { guest } = host;
    /**
     * The method in `slot` of the stream's vtable, its HRESULT.
     *
     * @param {number} stream @param {number} slot @param {number[]} args
     */
    const method = async(stream, slot, args)=>
        (await host.callGuest(guest.method(stream, slot), [stream, ...args])) | 0;
    /**
     * Memory of `bytes` for the length of `use`; null when none is left.
     *
     * @template T
     * @param {number} bytes @param {(at: number) => Promise<T>} use
     * @returns {Promise<T | null>}
     */
    const withBlock = async(bytes, use)=>{
        const at = host.allocate(bytes);
        if (at === 0)
        {
            return null;
        }
        try
        {
            return await use(at);
        }
        finally
        {
            host.free(at);
        }
    };
    return {
        /**
         * Every byte from where the stream stands to its end, handed to `use`
         * where it was read and given back after: what `use` answers, or null
         * when a read failed or no memory was left.
         *
         * @template T
         * @param {number} stream @param {(bytes: Uint8Array) => T} use  reads them at once
         * @returns {Promise<T | null>}
         */
        read: (stream, use)=>withBlock(4, async count=>{
            const { allocate, free } = host;
            const block = await readToEnd({ allocate, free, guest }, async(at, want)=>{
                const hr = await method(stream, 3, [at, want, count]);
                return hr < 0 ? -1 : Math.min(guest.u32(count), want);
            }, { chunk: CHUNK, shortEnds: true });
            if (!block)
            {
                return null;
            }
            try
            {
                return withGuestBytes(guest, block.at, block.length, use);
            }
            finally
            {
                free(block.at);
            }
        }),
        /**
         * Bytes written where the stream stands, whole: the HRESULT, or
         * E_OUTOFMEMORY when no memory was left to pass them in.
         *
         * @param {number} stream @param {import('./codecs.js').Encoding} file
         */
        write: async(stream, file)=>(await withBlock(file.size + 4, async at=>{
            let cursor = at + 4;
            guest.set32(at, 0);
            file.write((length, fill, unit = length)=>{
                if (length)
                {
                    writeRecords(guest, cursor, length, fill, unit);
                    cursor += length;
                }
            });
            const hr = await method(stream, 4, [at + 4, file.size, at]);
            return hr < 0 || guest.u32(at) === file.size ? hr : 0x80030070 | 0;
        })) ?? (0x8007000e | 0),
    };
}
