/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run-length encodings of a DIB, BI_RLE8 and BI_RLE4, as the BITMAPINFOHEADER
 * documentation lays them out: a pair is a run (a count and the index it
 * repeats) or an escape - 0,0 ends a line, 0,1 ends the picture, 0,2,dx,dy moves
 * on, 0,n with n of three or more is n indices given one by one, padded to a
 * word. What msrle32, the system's run-length codec, reads and writes.
 */

import { putBlock } from '../common/kept.js';
import { ByteRange } from '../../../system/byte-range.js';
import { bufferPort, compareGuestBytes, guestBytesEqual, verifyGuestRange }
    from '../../../system/port.js';
import { byteOf, GuestSpan, sourceFields } from '../../../system/byte-source.js';

/**
 * Reads a run-length picture into one index a pixel, bottom row first as the
 * DIB keeps it. A pixel the picture never reaches keeps what `into` had: a
 * frame that moves on (0,2) or ends early leaves the previous frame there.
 *
 * @param {import('../../../system/byte-source.js').ByteSource} source
 * @param {number} width @param {number} height
 * @param {4 | 8} depth
 * @param {Uint8Array} [into]  width * height indices to draw over
 * @returns {Uint8Array}
 */
export function decodeRle(source, width, height, depth, into = new Uint8Array(width * height)){
    const data = sourceFields(source);
    let x = 0;
    let y = 0;
    let at = 0;
    /** @param {number} index */
    const put = index=>{
        if (x < width && y < height)
        {
            into[y * width + x] = index;
        }
        x++;
    };
    while (at + 1 < data.byteLength && y < height)
    {
        const count = data.getUint8(at);
        const value = data.getUint8(at + 1);
        at += 2;
        if (count > 0)
        {
            for (let i = 0; i < count; i++)
            {
                put(depth === 8 ? value : (i & 1) === 0 ? value >> 4 : value & 15);
            }
            continue;
        }
        if (value === 0)
        {
            x = 0;
            y++;
        }
        else if (value === 1)
        {
            break;
        }
        else if (value === 2)
        {
            x += at < data.byteLength ? data.getUint8(at) : 0;
            y += at + 1 < data.byteLength ? data.getUint8(at + 1) : 0;
            at += 2;
        }
        else
        {
            const bytes = depth === 8 ? value : (value + 1) >> 1;
            for (let i = 0; i < value; i++)
            {
                const pos = at + (depth === 8 ? i : i >> 1);
                const byte = pos < data.byteLength ? data.getUint8(pos) : 0;
                put(depth === 8 ? byte : (i & 1) === 0 ? byte >> 4 : byte & 15);
            }
            at += bytes + (bytes & 1);
        }
    }
    return into;
}

/**
 * The next run or literal group. The encoder interleaves input reads and
 * output writes, so keep the source address and read each byte on demand.
 * @param {import('../../../system/byte-source.js').ByteSource} row
 * @param {number} at @param {number} left
 */
function command(row, at, left){
    const value = byteOf(row, at);
    if (left === 1)
    {
        return 1 | value << 8;
    }
    const length = Math.min(left, 255);
    let next = byteOf(row, at + 1);
    if (next === value)
    {
        let run = 2;
        while (run < length && byteOf(row, at + run) === value)
        {
            run++;
        }
        return run | value << 8;
    }
    let count = 1;
    while (count < length)
    {
        if (count + 1 < left)
        {
            const following = byteOf(row, at + count + 1);
            if (next === following)
            {
                break;
            }
            next = following;
        }
        count++;
    }
    return count < 3 ? 1 | value << 8 : count << 8;
}

/**
 * Write BI_RLE8 pairs and literal groups into their final memory. No
 * assembled encoded frame or array of JS numbers is needed.
 * @param {import('../../../system/port.js').Port} out @param {number} address
 * @param {import('../../../system/byte-source.js').ByteSource} source
 * @param {number} width @param {number} height @param {number} stride
 * @param {(row: number) => boolean} unchanged
 */
function writeRows(out, address, source, width, height, stride, unchanged){
    let target = address;
    for (let y = 0; y < height; y++)
    {
        const end = y * stride + width;
        let at = unchanged(y) ? end : y * stride;
        while (at < end)
        {
            const pair = command(source, at, end - at);
            out.set16(target, pair);
            target += 2;
            if (pair & 255)
            {
                at += pair & 255;
                continue;
            }
            const length = pair >>> 8;
            putBlock(out, target, source instanceof GuestSpan ? source.address : source,
                length, at);
            at += length;
            target += length;
            if (length & 1)
            {
                out.set8(target++, 0);
            }
        }
        out.set16(target, 0);
        target += 2;
    }
    out.set16(target, 0x100);
    return target + 2 - address;
}

/** @param {number} width @param {number} height */
export const worstRle8 = (width, height)=>(width * 2 + 2) * height + 2;

/** @param {import('../common/guest.js').Guest} guest */
export function createRle8Encoder(guest){
    const history = new ByteRange(guest.run);
    let lastWidth = 0;
    const clear = ()=>history.dispose();
    return {
        clear,
        /**
         * @param {number} input @param {number} output @param {number} previous
         * @param {number} width @param {number} height @param {number} stride
         * @param {boolean} force
         */
        write(input, output, previous, width, height, stride, force){
            const size = stride * height;
            verifyGuestRange(guest, input, size);
            const end = output + worstRle8(width, height);
            const overlaps = (/** @type {number} */ at)=>at < end && output < at + size;
            if (previous)
            {
                clear();
            }
            const same = (/** @type {number} */ y)=>!force
                && compareGuestBytes(guest.foldBytes, input + y * stride,
                    previous + y * stride, width) === 0;
            if (previous && !overlaps(input) && !overlaps(previous))
            {
                const source = new GuestSpan(guest, input, size);
                return { key: force, length: writeRows(guest, output, source, width, height,
                    stride, same) };
            }

            // Without a caller-owned previous frame, keep exactly one. A byte
            // per row records equality before an overlapping output can write.
            const key = force || (!previous && (lastWidth !== width || history.used !== size));
            if (key)
            {
                history.used = 0;
            }
            history.reserve(size + height);
            const frame = history.bytes;
            try
            {
                for (let y = 0; y < height; y++)
                {
                    const row = frame.subarray(y * stride, y * stride + width);
                    const start = input + y * stride;
                    const equal = !key && (previous ? same(y)
                        : guestBytesEqual(guest.foldBytes, start, row));
                    frame[size + y] = equal ? 1 : 0;
                    if (!equal)
                    {
                        guest.snapshot(start, width, row);
                    }
                }
                const length = writeRows(guest, output, frame, width, height, stride,
                    y=>frame[size + y] !== 0);
                history.used = size;
                lastWidth = width;
                return { key, length };
            }
            catch (e){
                clear();
                throw e;
            }
            finally
            {
                if (previous)
                {
                    clear();
                }
            }
        },
    };
}

/**
 * Standalone encoder over byte arrays.
 * @param {Uint8Array} bits @param {number} width @param {number} height
 * @param {number} stride @param {Uint8Array | null} previous
 */
export function encodeRle8(bits, width, height, stride, previous){
    const bytes = new Uint8Array(worstRle8(width, height));
    const length = writeRows(bufferPort(bytes), 0, bits, width, height, stride, y=>{
        if (!previous)
        {
            return false;
        }
        const start = y * stride;
        for (let i = start; i < start + width; i++)
        {
            if (bits[i] !== previous[i])
            {
                return false;
            }
        }
        return true;
    });
    return bytes.subarray(0, length);
}
