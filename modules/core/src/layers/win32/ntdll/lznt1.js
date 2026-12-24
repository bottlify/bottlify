/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { ByteRange, roomDenied } from '../../../system/byte-range.js';
import { byteAt, guestInput } from '../kernel32/byte-input.js';
import { wholeAddress } from '../common/pointers.js';

/**
 * LZNT1, the compression NTFS and the Rtl compression calls use, as
 * [MS-XCA] 2.5 lays it out.
 *
 * The data is cut into chunks of 4096 bytes. Each chunk starts with a
 * little-endian header: its stored size less three in the low twelve bits,
 * the signature 3 above them, and the top bit set when the chunk is
 * compressed. A compressed chunk is a run of flag bytes, each followed by up
 * to eight tokens: a clear bit a literal byte, a set bit a two-byte copy
 * token whose split between displacement and length depends on how far into
 * the chunk it stands. A chunk that would not shrink is stored as it is. A
 * header of zero ends the stream before the input does.
 */

/** COMPRESSION_FORMAT_LZNT1. */
const COMPRESSION_FORMAT_LZNT1 = 2;
/** @typedef {import('../kernel32/byte-input.js').ByteInput} Input */

/** The bytes a chunk holds once it is decompressed. */
const CHUNK = 4096;
const SIGNATURE = 0x3000;
const COMPRESSED = 0x8000;
/** The shortest copy a token can say. */
const MIN_MATCH = 3;

/**
 * The split of a copy token at a position in its chunk: the bits that say the
 * length, and how far the displacement is shifted above them.
 *
 * @param {number} position  bytes of the chunk already produced, at least 1
 */
function split(position){
    let lengthMask = 0xfff;
    let shift = 12;
    for (let at = position - 1; at >= 0x10; at >>= 1)
    {
        lengthMask >>= 1;
        shift--;
    }
    return { lengthMask, shift };
}

/**
 * Compresses one chunk of at most 4096 bytes: its tokens, or null when they
 * would take more room than the bytes themselves.
 *
 * @param {Input} data @param {number} base @param {number} size
 * @param {Uint8Array} out
 */
function compressChunk(data, base, size, out){
    let written = 0;
    let at = 0;
    while (at < size)
    {
        const flagAt = written++;
        let flags = 0;
        for (let bit = 0; bit < 8 && at < size; bit++)
        {
            const { lengthMask, shift } = split(Math.max(at, 1));
            const longest = Math.min(lengthMask + MIN_MATCH, size - at);
            const farthest = Math.min(at, (0xffff >>> shift) + 1);
            let bestLength = 0;
            let bestDistance = 0;
            for (let distance = 1; distance <= farthest; distance++)
            {
                let length = 0;
                while (length < longest && byteAt(data, base + at + length)
                    === byteAt(data, base + at - distance + length))
                {
                    length++;
                }
                if (length > bestLength)
                {
                    bestLength = length;
                    bestDistance = distance;
                    if (length === longest)
                    {
                        break;
                    }
                }
            }
            if (bestLength >= MIN_MATCH)
            {
                const token = ((bestDistance - 1) << shift) | (bestLength - MIN_MATCH);
                out[written++] = token & 0xff;
                out[written++] = token >>> 8;
                flags |= 1 << bit;
                at += bestLength;
            }
            else
            {
                out[written++] = byteAt(data, base + at++);
            }
            if (written >= size)
            {
                return null;
            }
        }
        out[flagAt] = flags;
    }
    return written;
}

/**
 * Compresses a buffer whole, chunk after chunk.
 *
 * @param {Input} data @param {ByteRange} output @param {number} [room]
 */
export function compress(data, output, room = Infinity){
    for (let at = 0; at < data.length; at += CHUNK)
    {
        const size = Math.min(CHUNK, data.length - at);
        const start = output.used;
        growFor(output, start + size + 2);
        const out = output.bytes.subarray(start + 2, start + 2 + size);
        const tokens = compressChunk(data, at, size, out);
        if (tokens === null)
        {
            for (let i = 0; i < size; i++)
            {
                out[i] = byteAt(data, at + i);
            }
        }
        const length = tokens ?? size;
        const header = (tokens ? COMPRESSED : 0) | SIGNATURE | (length + 2 - MIN_MATCH);
        output.bytes[start] = header;
        output.bytes[start + 1] = header >>> 8;
        output.used += length + 2;
        if (output.used > room)
        {
            break;
        }
    }
    return output.result();
}

/** Grow for actual chunks, independent of the caller's possibly huge capacity.
 * @param {ByteRange} output @param {number} need
 */
function growFor(output, need){
    if (output.bytes.length < need)
    {
        output.reserve(Math.max(need, output.bytes.length * 2));
    }
}

/**
 * Decode into the final range, keeping a chunk's history for its back-references.
 * @param {Input} input @param {number} from @param {number} end
 * @param {boolean} compressed @param {Uint8Array} out
 */
function decodeChunk(input, from, end, compressed, out){
    if (!compressed)
    {
        const count = Math.min(out.length, end - from);
        for (let i = 0; i < count; i++)
        {
            out[i] = byteAt(input, from + i);
        }
        return count;
    }
    let written = 0;
    let at = from;
    while (at < end && written < out.length)
    {
        const flags = byteAt(input, at++);
        for (let bit = 0; bit < 8 && at < end && written < out.length; bit++)
        {
            if ((flags & (1 << bit)) === 0)
            {
                out[written++] = byteAt(input, at++);
                continue;
            }
            if (at + 2 > end)
            {
                return null;
            }
            const token = byteAt(input, at) | byteAt(input, at + 1) << 8;
            at += 2;
            if (written === 0)
            {
                return null;
            }
            const { lengthMask, shift } = split(written);
            const distance = (token >>> shift) + 1;
            if (distance > written)
            {
                return null;
            }
            const length = (token & lengthMask) + MIN_MATCH;
            for (let copied = 0; copied < length && written < out.length; copied++)
            {
                out[written] = out[written - distance];
                written++;
            }
        }
    }
    return written;
}

/**
 * Decompresses a stream into at most `room` bytes, from `offset` on.
 *
 * The stream must hold a whole first chunk, however little is asked of it;
 * the chunks are read until the room is full, a zero header or the input
 * ends. A fragment (`fragment`) is read as RtlDecompressFragment reads it:
 * whole chunks before the offset are passed over, though each must be
 * complete; the chunk the offset falls in counts from it, and an offset past
 * the end of that chunk's data reads the rest of its 4096 bytes as zeros; a
 * stored chunk read must be a whole one, 4096 bytes, as [MS-XCA] has every
 * chunk but the last.
 *
 * @param {Input} input
 * @param {number} room
 * @param {ByteRange} output
 * @param {number} [offset]
 * @param {boolean} [fragment]
 * @returns {{ bytes: Uint8Array } | { bad: true }}  bad: a chunk that cannot be read
 */
export function decompress(input, room, output, offset = 0, fragment = offset > 0){
    let written = 0;
    let at = 0;
    let chunk = 0;
    const first = Math.floor(offset / CHUNK);
    if (input.length < 2)
    {
        return { bad: true };
    }
    while (at + 2 <= input.length)
    {
        const header = byteAt(input, at) | byteAt(input, at + 1) << 8;
        if (header === 0)
        {
            break;
        }
        const stored = (header & 0xfff) + MIN_MATCH - 2;
        at += 2;
        const end = at + stored;
        if (end > input.length)
        {
            return { bad: true };
        }
        if (written >= room)
        {
            break;
        }
        if (chunk < first)
        {
            at = end;
            chunk++;
            continue;
        }
        const compressed = (header & COMPRESSED) !== 0;
        if (fragment && !compressed && stored !== CHUNK)
        {
            return { bad: true };
        }
        const within = chunk === first ? offset % CHUNK : 0;
        const size = Math.min(CHUNK, within + room - written);
        growFor(output, written + size);
        const out = output.bytes.subarray(written, written + size);
        const decoded = decodeChunk(input, at, end, compressed, out);
        if (decoded === null)
        {
            return { bad: true };
        }
        if (within > decoded)
        {
            out.fill(0, 0, size - within);
            written += size - within;
        }
        else
        {
            if (within)
            {
                out.copyWithin(0, within, decoded);
            }
            written += decoded - within;
        }
        output.used = written;
        at = end;
        chunk++;
    }
    return { bytes: output.result() };
}

const STATUS_SUCCESS = 0;
const STATUS_NO_MEMORY = 0xc0000017;
const STATUS_BUFFER_TOO_SMALL = 0xc0000023;
const STATUS_INVALID_PARAMETER = 0xc000000d;
const STATUS_UNSUPPORTED_COMPRESSION = 0xc000025f;
const STATUS_BAD_COMPRESSION_BUFFER = 0xc0000242;
/** COMPRESSION_FORMAT_NONE and COMPRESSION_FORMAT_DEFAULT: no format at all. */
const FORMAT_NONE = 0;
const FORMAT_DEFAULT = 1;
/** The low byte of the format word is the format; the rest the engine. */
const FORMAT_MASK = 0xff;
/** What a compression and a fragment's decompression ask of their work space. */
const WORKSPACE = 0x10000;
const FRAGMENT_WORKSPACE = CHUNK;

/**
 * The status a format word is refused with, or null for LZNT1: none and the
 * default are no format, any other is one this system does not have.
 *
 * @param {number} format
 */
function refused(format){
    const kind = format & FORMAT_MASK;
    if (kind === FORMAT_NONE || kind === FORMAT_DEFAULT)
    {
        return STATUS_INVALID_PARAMETER;
    }
    return kind === COMPRESSION_FORMAT_LZNT1 ? null : STATUS_UNSUPPORTED_COMPRESSION;
}

/**
 * The Rtl compression calls over LZNT1.
 *
 * @param {{ guest: import('../common/guest.js').Guest }} host
 */
export function createCompressionFunctions(host){
    const { guest } = host;
    /** @param {number} address @param {number} length */
    const read = (address, length)=>((length >>> 0) === 0 ? new Uint8Array(0)
        : guestInput(guest, wholeAddress(address), length >>> 0));

    /**
     * Decompresses into the caller's buffer: RtlDecompressBuffer's body, and
     * RtlDecompressFragment's (`fragment`, from `offset` on).
     *
     * @param {number[]} args  format, out, room, input, inputLength
     * @param {number} offset @param {boolean} fragment @param {number} final
     */
    const decompressInto = ([format, out, room, input, length], offset, fragment, final)=>{
        const refusal = refused(format & 0xffff);
        if (refusal !== null)
        {
            return refusal;
        }
        const output = new ByteRange(guest.run);
        try
        {
            const result = decompress(read(input, length), room >>> 0, output, offset, fragment);
            if ('bad' in result)
            {
                return STATUS_BAD_COMPRESSION_BUFFER;
            }
            const { bytes } = result;
            if (bytes.length > 0)
            {
                guest.setBytes(wholeAddress(out), bytes);
            }
            guest.set32(wholeAddress(final), bytes.length);
            return STATUS_SUCCESS;
        }
        catch (e){
            if (roomDenied(e))
            {
                return STATUS_NO_MEMORY;
            }
            throw e;
        }
        finally
        {
            output.dispose();
        }
    };

    return {
        RtlGetCompressionWorkSpaceSize: {
            sig: 'NTSTATUS RtlGetCompressionWorkSpaceSize(USHORT CompressionFormatAndEngine, '
                + 'PULONG CompressBufferWorkSpaceSize, PULONG CompressFragmentWorkSpaceSize)',
            /** @param {number[]} args */
            handler: ([format, buffer, fragment])=>{
                const refusal = refused(format & 0xffff);
                if (refusal !== null)
                {
                    return refusal;
                }
                guest.set32(wholeAddress(buffer), WORKSPACE);
                guest.set32(wholeAddress(fragment), FRAGMENT_WORKSPACE);
                return STATUS_SUCCESS;
            },
        },

        /** The whole buffer or nothing: what does not fit is STATUS_BUFFER_TOO_SMALL. */
        RtlCompressBuffer: {
            sig: 'NTSTATUS RtlCompressBuffer(USHORT CompressionFormatAndEngine, '
                + 'PUCHAR UncompressedBuffer, ULONG UncompressedBufferSize, '
                + 'PUCHAR CompressedBuffer, ULONG CompressedBufferSize, '
                + 'ULONG UncompressedChunkSize, PULONG FinalCompressedSize, PVOID WorkSpace)',
            /** @param {number[]} args */
            handler: ([format, input, length, out, room, , final])=>{
                const refusal = refused(format & 0xffff);
                if (refusal !== null)
                {
                    return refusal;
                }
                const output = new ByteRange(guest.run);
                try
                {
                    const packed = compress(read(input, length), output, room >>> 0);
                    if (packed.length > (room >>> 0))
                    {
                        return STATUS_BUFFER_TOO_SMALL;
                    }
                    if (packed.length > 0)
                    {
                        guest.setBytes(wholeAddress(out), packed);
                    }
                    guest.set32(wholeAddress(final), packed.length);
                    return STATUS_SUCCESS;
                }
                catch (e){
                    if (roomDenied(e))
                    {
                        return STATUS_NO_MEMORY;
                    }
                    throw e;
                }
                finally
                {
                    output.dispose();
                }
            },
        },

        /**
         * As much as the buffer holds; a chunk that cannot be read is
         * STATUS_BAD_COMPRESSION_BUFFER.
         */
        RtlDecompressBuffer: {
            sig: 'NTSTATUS RtlDecompressBuffer(USHORT CompressionFormat, '
                + 'PUCHAR UncompressedBuffer, ULONG UncompressedBufferSize, '
                + 'PUCHAR CompressedBuffer, ULONG CompressedBufferSize, '
                + 'PULONG FinalUncompressedSize)',
            /** @param {number[]} args */
            handler: args=>decompressInto(args, 0, false, args[5]),
        },

        /** RtlDecompressBuffer with a work space it does not need here. */
        RtlDecompressBufferEx: {
            sig: 'NTSTATUS RtlDecompressBufferEx(USHORT CompressionFormat, '
                + 'PUCHAR UncompressedBuffer, ULONG UncompressedBufferSize, '
                + 'PUCHAR CompressedBuffer, ULONG CompressedBufferSize, '
                + 'PULONG FinalUncompressedSize, PVOID WorkSpace)',
            /** @param {number[]} args */
            handler: args=>decompressInto(args, 0, false, args[5]),
        },

        /** The decompressed bytes from FragmentOffset on. */
        RtlDecompressFragment: {
            sig: 'NTSTATUS RtlDecompressFragment(USHORT CompressionFormat, '
                + 'PUCHAR UncompressedFragment, ULONG UncompressedFragmentSize, '
                + 'PUCHAR CompressedBuffer, ULONG CompressedBufferSize, ULONG FragmentOffset, '
                + 'PULONG FinalUncompressedSize, PVOID WorkSpace)',
            /** @param {number[]} args */
            handler: args=>decompressInto(args, args[5] >>> 0, true, args[6]),
        },
    };
}
