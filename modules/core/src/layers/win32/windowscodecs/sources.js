/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { writeRecords } from '../../../system/records.js';
/**
 * What every IWICBitmapSource is to the rest of WIC: a size, a pixel format,
 * a resolution, perhaps a palette, and the packed rows of any rectangle of
 * it. Decoded frames, bitmaps and the transforms over them (converter,
 * scaler, clipper, flip-rotator) are sources here; a source the program
 * wrote itself is reached through its vtable, as Windows reaches it, so a
 * transform over it pulls only the rectangles it is asked for.
 *
 * Errors are CodecErrors carrying the HRESULT the caller is answered with.
 */

import { CodecError, WINCODEC, cropRows, shiftRow } from './frames.js';
import { ImageBytes } from '../../media/internal/encoded-image.js';
import { MADE_BYTES, guestFields } from '../../../system/port.js';
import { converts, formatOf, putRow, rowBytes } from './formats.js';
import { rowsOf } from '../images-rust/rows.js';
import { GUID } from './layout.js';
import { wholeAddress } from '../common/pointers.js';

const E_INVALIDARG = 0x80070057 | 0;

/** @typedef {import('./formats.js').PixelFormat} PixelFormat */
/** @typedef {ReturnType<typeof rowsOf>} Pixels */
/** @typedef {{ x: number, y: number, width: number, height: number }} Rect */

/**
 * @typedef {Object} Description
 * @property {number} width
 * @property {number} height
 * @property {string} format  the pixel format's GUID, braced
 * @property {number} dpiX
 * @property {number} dpiY
 */

/**
 * @typedef {{start: number, end: number, size: number, stage: boolean, linear?: Source,
 *     temp: number, access: GuestAccess, order?: {end: number, pitch: number,
 *     read: (y: number) => void}}} Destination
 * @typedef {{guest: GuestAccess['guest'], address: number, length: number,
 *     packed: number}} GuestRows
 * @typedef {Uint8Array | GuestRows} Output
 */

/**
 * @typedef {(((y: number) => import('./formats.js').PixelRow) &
 *     {address?: (y: number) => number})} ReadRow
 * @typedef {(out: Output, first: number) => void} Render
 * @typedef {(thread: unknown, rect: Rect, work: PixelWork, dest?: Destination) =>
 *     Promise<{row: number, fill: Render}>} Prepare
 */

/**
 * Null bytes select the guest bitmap at offset. Bit mode permits unaligned rectangles.
 * @typedef {{bytes: Uint8Array | null, guest?: import('../common/guest.js').Guest,
 *     offset: number, stride: number, shift?: number, bits?: number, mapped?: boolean}} Layout
 * @typedef {(rect: Rect, mode?: 'bits') => Layout | null} Rows
 * @typedef {(thread: unknown, rect: Rect, work: PixelWork, row: number) => Promise<Layout>} Load
 * @typedef {(thread: unknown, rect: Rect, work?: PixelWork) => Promise<Uint8Array>} Copy
 * @typedef {(thread: unknown, rect: Rect, access: GuestAccess,
 *     address: number, stride: number, widthBytes: number) => Promise<boolean>} WriteTo
 */

/**
 * @typedef {Object} Source
 * @property {Prepare} [prepare]
 * @property {(thread: unknown) => Promise<Description>} describe
 * @property {(thread: unknown) => Promise<number[] | null>} palette
 * @property {Copy} [copy]  independent packed rows for standalone callers
 * @property {Load} [load]  borrowed rows from a guest callback
 * @property {Fresh} [writeFresh]  The caller discards the unpublished bitmap on failure.
 * @property {Rows} [rows] @property {WriteTo} [writeTo]  False leaves the destination intact.
 */

/**
 * @typedef {(thread: unknown, rect: Rect, address: number, stride: number) => Promise<void>} Fresh
 * @typedef {Source & {copy: Copy, writeTo: WriteTo}} Transform
 */

/**
 * What a source over guest objects needs: guest memory, a heap block to hand
 * a guest method, and the call.
 *
 * @typedef {Object} GuestAccess
 * @property {import('../common/guest.js').Guest} guest
 * @property {{ allocate: (bytes: number) => number, free: (address: number) => void }} heap
 * @property {(thread: unknown, pointer: number, slot: number, args: number[]) => Promise<number>}
 *     method  a vtable slot of a guest object, its HRESULT
 */

/**
 * One synchronous render after the last callback. A transform chain has
 * one underlying source, whose guest CopyPixels can fail after writing.
 * Keep its output in that same guest block until the whole render ends.
 */
export class PixelWork extends ImageBytes {
    /** @type {GuestAccess | null} */
    access = null;
    block = 0;

    /** @param {GuestAccess} access @param {number} size */
    input(access, size){
        if (this.block)
        {
            throw new CodecError(0x8000ffff | 0, 'WIC operation already holds a source');
        }
        const at = wholeAddress(access.heap.allocate(size));
        if (!at)
        {
            throw new CodecError(0x8007000e | 0, 'no memory for a guest bitmap source');
        }
        this.access = access;
        this.block = at;
        access.guest.fill(at, 0, size);
        return at;
    }

    dispose(){
        try
        {
            if (this.block)
            {
                const at = this.block;
                this.block = 0;
                this.access?.heap.free(at);
                this.access = null;
            }
        }
        finally
        {
            super.dispose();
        }
    }
}

/**
 * Runs `use` with a zeroed heap block of `bytes`, freed after.
 *
 * @template T
 * @param {GuestAccess} access @param {number} bytes @param {(at: number) => Promise<T>} use
 * @returns {Promise<T>}
 */
export async function withBlock(access, bytes, use){
    const at = wholeAddress(access.heap.allocate(Math.max(4, bytes)));
    if (at === 0)
    {
        throw new CodecError(0x8007000e | 0, 'no memory for a block a guest method fills');
    }
    try
    {
        access.guest.fill(at, 0, Math.max(4, bytes));
        return await use(at);
    }
    finally
    {
        access.heap.free(at);
    }
}

/** @param {number} hr @param {string} what */
const check = (hr, what)=>{
    if ((hr | 0) < 0)
    {
        throw new CodecError(hr | 0, `${what} answered ${(hr >>> 0).toString(16)}`);
    }
};

/**
 * A source the program implemented: IWICBitmapSource's GetSize (3),
 * GetPixelFormat (4), GetResolution (5), CopyPalette (6), CopyPixels (7).
 * Its palette comes through an IWICPalette `makePalette` publishes.
 *
 * @param {GuestAccess} access @param {number} pointer
 * @param {(thread: unknown) => Promise<{ pointer: number, colours: () => number[],
 *     done: () => void }>} makePalette
 * @returns {Source}
 */
export function guestSource(access, pointer, makePalette){
    /** @param {unknown} thread @param {Rect} rect @param {number} at
     * @param {number} stride @param {number} buffer */
    const copy = async(thread, rect, at, stride, buffer)=>{
        access.guest.set32s(at, [rect.x, rect.y, rect.width, rect.height]);
        check(await access.method(thread, pointer, 7, [at, stride, stride * rect.height, buffer]),
            'CopyPixels');
    };
    /** @type {Source} */
    const self = {
        describe: thread=>withBlock(access, 32, async at=>{
            check(await access.method(thread, pointer, 3, [at, at + 4]), 'GetSize');
            check(await access.method(thread, pointer, 4, [at + 8]), 'GetPixelFormat');
            const { guest } = access;
            const width = guest.u32(at);
            const height = guest.u32(at + 4);
            const format = guest.guid(at + 8);
            check(await access.method(thread, pointer, 5, [at + 8, at + 16]), 'GetResolution');
            return { width, height, format, dpiX: guest.f64(at + 8), dpiY: guest.f64(at + 16) };
        }),
        palette: async thread=>{
            const palette = await makePalette(thread);
            try
            {
                const hr = await access.method(thread, pointer, 6, [palette.pointer]);
                return hr < 0 ? null : palette.colours();
            }
            finally
            {
                palette.done();
            }
        },
        writeFresh: (thread, rect, address, stride)=>
            withBlock(access, 16, at=>copy(thread, rect, at, stride, address)),
        load: async(thread, rect, work, stride)=>{
            const at = work.input(access, 16 + stride * rect.height);
            await copy(thread, rect, at, stride, at + 16);
            return { bytes: null, guest: access.guest, offset: at + 16, stride };
        },
    };
    return self;
}

/**
 * A source over decoded or held pixels: a frame, or a bitmap whose bytes
 * `pixels` reads when asked (a bitmap's live in guest memory).
 *
 * @param {Description} description
 * @param {() => number[] | null} palette
 * @param {() => { bytes: Uint8Array, stride: number }} pixels
 * @returns {Source & {copy: Copy}}
 */
export function heldSource(description, palette, pixels){
    return {
        describe: async()=>description,
        palette: async()=>palette(),
        rows: (rect, mode)=>{
            const f = /** @type {PixelFormat} */ (formatOf(description.format));
            const bit = rect.x * f.bpp;
            if (bit % 8 !== 0 && mode !== 'bits')
            {
                return null;
            }
            const { bytes, stride } = pixels();
            return { bytes, offset: rect.y * stride + Math.floor(bit / 8), stride,
                shift: bit & 7, bits: rect.width * f.bpp };
        },
        copy: async(_, rect)=>{
            const f = /** @type {PixelFormat} */ (formatOf(description.format));
            const { bytes, stride } = pixels();
            return cropRows(bytes, stride, f.bpp, rect);
        },
    };
}

/** @param {Description} d @param {Rect | null} rect */
export function checkedRect(d, rect){
    const r = rect ?? { x: 0, y: 0, width: d.width, height: d.height };
    if (r.x < 0 || r.y < 0 || r.width < 0 || r.height < 0 || r.x + r.width > d.width
        || r.y + r.height > d.height)
    {
        throw new CodecError(E_INVALIDARG, 'a rectangle outside the source');
    }
    return r;
}

/**
 * Visit disjoint rows ending within their input forwards, then the rest
 * backwards. Each deferred input ends before its output ends, so later
 * writes cannot touch it. Within a row use scratch or memmove.
 *
 * @param {number} height @param {number} inputEnd @param {number} inputPitch
 * @param {number} outputEnd @param {number} outputPitch
 * @param {(y: number) => void} visit
 */
export function overlappingRows(height, inputEnd, inputPitch, outputEnd, outputPitch, visit){
    for (let y = 0; y < height; y++)
    {
        if (outputEnd + y * outputPitch <= inputEnd + y * inputPitch)
        {
            visit(y);
        }
    }
    for (let y = height - 1; y >= 0; y--)
    {
        if (outputEnd + y * outputPitch > inputEnd + y * inputPitch)
        {
            visit(y);
        }
    }
}

/**
 * Write whole output rows without touching the destination's padding.
 *
 * @param {import('../common/guest.js').Guest} guest @param {number} address
 * @param {number} stride @param {number} row @param {number} height
 * @param {Render} fill @param {Destination['order']} [order]
 */
function writeRows(guest, address, stride, row, height, fill, order){
    const output = { guest, address, length: row, packed: 0 };
    /** @param {number} y */
    const visit = y=>{
        order?.read(y);
        output.address = address + y * stride;
        fill(output, y);
    };
    if (order)
    {
        overlappingRows(height, order.end, order.pitch, address + row, stride, visit);
    }
    else if (stride === row)
    {
        output.length = row * height;
        fill(output, 0);
    }
    else
    {
        for (let y = 0; y < height; y++)
        {
            visit(y);
        }
    }
}

/**
 * The codec consumes a decoded row without further guest reads. Only
 * a physical boundary through the output record needs run storage.
 * @param {Output} out @param {number} at @param {number} size
 * @param {(bytes: Uint8Array) => void} encode
 */
function encodeRow(out, at, size, encode){
    if (out instanceof Uint8Array)
    {
        encode(out.subarray(at, at + size));
    }
    else
    {
        writeRecords(out.guest, out.address + at, size, encode, size);
    }
}

/**
 * Finish all guest callbacks before writing. A live row is borrowed only for
 * the synchronous consumer. A nested transform renders one bounded band at a
 * time, so neither the port's shared scratch nor its lifetime is nested.
 *
 * @param {Source} source @param {unknown} thread @param {Rect} rect
 * @param {PixelFormat} f @param {PixelWork} work @param {Destination} [dest]
 * @returns {Promise<ReadRow>}
 */
async function readRows(source, thread, rect, f, work, dest){
    if (source.prepare)
    {
        const { row, fill } = await source.prepare(thread, rect, work, dest);
        const count = Math.max(1, Math.min(rect.height, Math.floor(MADE_BYTES / row)));
        const band = work.allocate(count * row);
        let first = -count;
        return y=>{
            if (y < first || y >= first + count)
            {
                first = Math.floor(y / count) * count;
                fill(band.subarray(0, Math.min(count, rect.height - first) * row), first);
            }
            return band.subarray((y - first) * row, (y - first + 1) * row);
        };
    }
    const row = rowBytes(f, rect.width);
    const input = source.rows?.(rect, 'bits') ?? await source.load?.(thread, rect, work, row);
    const shift = input?.shift ?? 0;
    const bits = rect.width * f.bpp;
    const size = Math.ceil((shift + bits) / 8);
    if (!input)
    {
        if (!source.copy)
        {
            throw new CodecError(E_INVALIDARG, 'bitmap source has no pixel reader');
        }
        const packed = await source.copy(thread, rect, work);
        return y=>packed.subarray(y * row, (y + 1) * row);
    }
    let start = input.offset;
    let pitch = input.stride;
    // Different views of one section may alias at disjoint virtual addresses.
    if (dest && !input.bytes && (input.mapped || (start < dest.end
        && dest.start < start + pitch * (rect.height - 1) + size)))
    {
        if (!input.mapped && dest.linear === source && pitch >= size)
        {
            const saved = work.allocate(size);
            const ready = shift ? work.allocate(row) : saved;
            dest.order = { end: start + size, pitch, read: y=>{
                dest.access.guest.snapshot(start + y * pitch, size, saved);
                if (shift)
                {
                    shiftRow(saved, shift, bits, ready);
                }
            } };
            return ()=>ready;
        }

        // A rotation or scale may revisit any input row. Keep the smaller
        // side in guest memory until the outermost transform finishes.
        const length = size * rect.height;
        dest.stage = dest.size <= length;
        dest.temp = wholeAddress(dest.access.heap.allocate(Math.min(dest.size, length)));
        if (!dest.temp)
        {
            throw new CodecError(0x8007000e | 0, 'no room for overlapping bitmap rows');
        }
        if (!dest.stage)
        {
            for (let y = 0; y < rect.height; y++)
            {
                dest.access.guest.copy(dest.temp + y * size, start + y * pitch, size);
            }
            start = dest.temp;
            pitch = size;
        }

    }
    const shifted = shift ? work.allocate(row) : null;
    /** @type {ReadRow} */
    const read = y=>{
        const at = start + y * pitch;
        const bytes = input.bytes ? input.bytes.subarray(at, at + size)
            : guestFields(/** @type {import('../common/guest.js').Guest} */ (input.guest), at,
                size);
        if (shifted)
        {
            shiftRow(bytes, shift, bits, shifted);
            return shifted;
        }
        return bytes;
    };
    // A renderer interleaving guest loads and stores must use addresses.
    // A borrowed DataView would not survive the first store.
    if (!input.bytes && !shifted)
    {
        read.address = y=>start + y * pitch;
    }
    return read;
}

/**
 * @param {Source['describe']} describe @param {Source['palette']} palette
 * @param {Prepare} prepare
 * @param {Source} [linear]  Only a direct conversion consumes exactly one input row per output.
 * @returns {Transform}
 */
function transformed(describe, palette, prepare, linear){
    return {
        describe, palette, prepare,
        copy: async(thread, rect, storage)=>{
            const work = new PixelWork(storage?.run);
            try
            {
                const { row, fill } = await prepare(thread, rect, work);
                const out = (storage ?? work).allocate(row * rect.height);
                fill(out, 0);
                return out;
            }
            finally
            {
                work.release();
            }
        },
        writeTo: async(thread, rect, access, address, stride, widthBytes)=>{
            const { guest } = access;
            /** @type {Destination} */
            const dest = { start: address, end: address + stride * (rect.height - 1) + widthBytes,
                size: widthBytes * rect.height, access, temp: 0, stage: false, linear };
            const work = new PixelWork(guest.run);
            try
            {
                const { row, fill } = await prepare(thread, rect, work, dest);
                if (row !== widthBytes)
                {
                    throw new CodecError(E_INVALIDARG, 'changed pixel row size');
                }
                if (dest.stage)
                {
                    writeRows(guest, dest.temp, row, row, rect.height, fill);
                    for (let y = 0; y < rect.height; y++)
                    {
                        guest.copy(address + y * stride, dest.temp + y * row, row);
                    }
                }
                else
                {
                    writeRows(guest, address, stride, row, rect.height, fill, dest.order);
                }
                return true;
            }
            finally
            {
                try
                {
                    if (dest.temp)
                    {
                        access.heap.free(dest.temp);
                    }
                }
                finally
                {
                    work.release();
                }
            }
        },
    };
}

/**
 * A source's pixels in another format; to an indexed one through `palette`.
 *
 * @param {Source} source @param {PixelFormat} to @param {number[] | null} palette
 * @returns {Transform}
 */
export function convertedSource(source, to, palette){
    return transformed(async thread=>({ ...await source.describe(thread), format: to.guid }),
        async()=>(to.indexed ? palette : null), async(thread, rect, work, dest)=>{
            const d = await source.describe(thread);
            const from = formatOf(d.format);
            if (!from || !converts(from, to))
            {
                throw new CodecError(WINCODEC.UNSUPPORTEDPIXELFORMAT, 'invalid source format');
            }
            // A nested transform already knows how to fill the final output.
            // Check the live format before forwarding a guest-backed source.
            if (from === to && source.prepare)
            {
                return source.prepare(thread, rect, work, dest);
            }
            const input = await readRows(source, thread, rect, from, work, dest);
            const fromPalette = from.indexed && from !== to
                ? words(await source.palette(thread), work) : null;
            const toPalette = to.indexed && from !== to ? words(palette, work) : null;
            const row = rowBytes(to, rect.width);
            const pixels = rowsOf(work.run ?? dest?.access.guest.run);
            return { row, fill: (out, y)=>{
                for (let at = 0; at < out.length; at += row, y++)
                {
                    if (from === to && input.address && !(out instanceof Uint8Array))
                    {
                        out.guest.copy(out.address + at, input.address(y), row);
                        continue;
                    }
                    encodeRow(out, at, row, bytes=>void pixels.convert(from, to, input(y),
                        rect.width, fromPalette, toPalette, bytes));
                }
            } };
        }, source);
}

/**
 * Whether a source's format is converted into `to` here, and why not.
 *
 * @param {string} fromGuid @param {string} toGuid
 * @returns {number} S_OK, or the HRESULT Initialize answers
 */
export function conversionOf(fromGuid, toGuid){
    const from = formatOf(fromGuid);
    const to = formatOf(toGuid);
    if (!to)
    {
        return WINCODEC.COMPONENTNOTFOUND;
    }
    if (!from || !converts(from, to))
    {
        return WINCODEC.UNSUPPORTEDOPERATION;
    }
    return 0;
}

/**
 * A rectangle of a source.
 *
 * @param {Source} source @param {Rect} clip
 * @returns {Source}
 */
export function clippedSource(source, clip){
    /** @param {Rect} rect */
    const translated = rect=>({ x: clip.x + rect.x, y: clip.y + rect.y,
        width: rect.width, height: rect.height });
    const write = source.writeTo;
    const prepare = source.prepare;
    const rows = source.rows;
    const load = source.load;
    const fresh = source.writeFresh;
    const copy = source.copy;
    return {
        describe: async thread=>({ ...await source.describe(thread), width: clip.width,
            height: clip.height }),
        palette: thread=>source.palette(thread),
        rows: rows && ((rect, mode)=>rows(translated(rect), mode)),
        writeFresh: fresh && ((thread, rect, address, stride)=>
            fresh(thread, translated(rect), address, stride)),
        load: load && ((thread, rect, work, row)=>load(thread, translated(rect), work, row)),
        prepare: prepare && ((thread, rect, work, dest)=>
            prepare(thread, translated(rect), work, dest)),
        writeTo: write && ((thread, rect, access, address, stride, widthBytes)=>
            write(thread, translated(rect), access, address, stride, widthBytes)),
        copy: copy && ((thread, rect, work)=>copy(thread, translated(rect), work)),
    };
}

/** A palette where the crate reads it. @param {number[] | null} colours @param {PixelWork} work */
function words(colours, work){
    if (!colours)
    {
        return null;
    }
    const bytes = work.allocate(colours.length * 4);
    const held = new Uint32Array(bytes.buffer, bytes.byteOffset, colours.length);
    held.set(colours);
    return held;
}

/**
 * A source whose rows are made of others than their own: `draw` makes one, or `band` several.
 *
 * @typedef {(y: number, bytes: Uint8Array) => void} DrawRow
 * @param {Source} source @param {Source['describe']} describe
 * @param {(pixels: Pixels, d: Description, f: PixelFormat, rect: Rect, input: ReadRow,
 *     work: PixelWork) => DrawRow} render
 * @returns {Transform}
 */
function geometrySource(source, describe, render){
    return transformed(describe, thread=>source.palette(thread), async(thread, rect, work, dest)=>{
        const d = await source.describe(thread);
        const f = formatOf(d.format);
        if (!f)
        {
            throw new CodecError(WINCODEC.UNSUPPORTEDPIXELFORMAT, 'invalid source format');
        }
        const whole = { x: 0, y: 0, width: d.width, height: d.height };
        const input = await readRows(source, thread, whole, f, work, dest);
        const row = rowBytes(f, rect.width);
        const draw = render(rowsOf(work.run ?? dest?.access.guest.run), d, f, rect, input, work);
        return { row, fill: (chunk, y)=>{
            for (let at = 0; at < chunk.length; at += row, y++)
            {
                encodeRow(chunk, at, row, bytes=>draw(y, bytes));
            }
        } };
    });
}

/**
 * A source's rows one after another in a plane of the work's, for a picture that is read down its
 * columns. Made at the first row asked for, once every guest callback is done.
 *
 * @param {PixelFormat} f @param {Description} d @param {ReadRow} input @param {PixelWork} work
 */
function planeOf(f, d, input, work){
    const pitch = rowBytes(f, d.width);
    /** @type {Uint8Array | null} */
    let plane = null;
    return ()=>{
        if (!plane)
        {
            plane = work.allocate(pitch * d.height);
            for (let y = 0; y < d.height; y++)
            {
                putRow(plane, y * pitch, input(y), pitch);
            }
        }
        return plane;
    };
}

/**
 * A source rotated by 0, 90, 180 or 270 degrees clockwise and then flipped,
 * as WICBitmapTransformOptions says (Rotate90 1, Rotate180 2, Rotate270 3,
 * FlipHorizontal 8, FlipVertical 16).
 *
 * @param {Source} source @param {number} options
 * @returns {Transform}
 */
export function flippedSource(source, options){
    const turns = options & 3;
    const swap = (turns & 1) === 1;
    return geometrySource(source, async thread=>{
        const d = await source.describe(thread);
        return swap ? { ...d, width: d.height, height: d.width, dpiX: d.dpiY, dpiY: d.dpiX }
            : d;
    }, (pixels, d, f, rect, input, work)=>{
        if (swap)
        {
            const plane = planeOf(f, d, input, work);
            return (y, bytes)=>pixels.turn(f, plane(), rowBytes(f, d.width), d, options,
                { x: rect.x, y: rect.y + y, width: rect.width, height: 1 }, bytes);
        }
        const reverseX = !!(options & 8) !== (turns === 2);
        const reverseY = !!(options & 16) !== (turns === 2);
        return (y, bytes)=>{
            const row = input(reverseY ? d.height - 1 - rect.y - y : rect.y + y);
            pixels[reverseX ? 'mirror' : 'part'](f, row, d.width, rect.x, rect.width, bytes);
        };
    });
}

/**
 * A source scaled to a size. Nearest neighbour (the pixel under each target
 * pixel's centre) for WICBitmapInterpolationModeNearestNeighbor, for indexed
 * formats and for formats read here not; every other mode averages the
 * source area under each target pixel, weighting the edge pixels by how much
 * of them it covers (the Fant scaler's way, used for linear and cubic too).
 *
 * @param {Source} source @param {number} width @param {number} height @param {number} mode
 * @returns {Transform}
 */
export function scaledSource(source, width, height, mode){
    return geometrySource(source, async thread=>{
        return { ...await source.describe(thread), width, height };
    }, (pixels, d, f, rect, input, work)=>{
        const sy = d.height / height;
        if (mode === 0 || f.indexed || !f.codec)
        {
            return (y, bytes)=>pixels.pick(f, input(Math.min(d.height - 1,
                Math.floor((rect.y + y + 0.5) * sy))), d.width, width, rect.x, rect.width, bytes);
        }
        // The rows under one of the target's, packed: adjacent ones share at most the last.
        const pitch = rowBytes(f, d.width);
        const held = work.allocate(pitch * Math.min(d.height, Math.ceil(sy) + 1));
        let first = -1;
        let past = -1;
        return (y, bytes)=>{
            const top = Math.floor((rect.y + y) * sy);
            const bottom = Math.min(d.height, Math.ceil((rect.y + y) * sy + sy));
            if (top !== first || bottom > past)
            {
                for (let v = top; v < bottom; v++)
                {
                    if (v === past - 1 && v > first)
                    {
                        held.copyWithin((v - top) * pitch, (v - first) * pitch,
                            (v - first + 1) * pitch);
                        continue;
                    }
                    putRow(held, (v - top) * pitch, input(v), pitch);
                }
                first = top;
                past = bottom;
            }
            pixels.average(f, held, first, pitch, d, { width, height }, rect.x, rect.y + y,
                rect.width, bytes);
        };
    });
}

/**
 * The colours of every pixel of a source as BGRA bytes, for a palette made of
 * them.
 *
 * @param {Source} source @param {unknown} thread @param {PixelWork} [work]
 * @returns {Promise<Uint8Array>}
 */
export async function bgraOf(source, thread, work){
    const d = await source.describe(thread);
    const target = /** @type {PixelFormat} */ (formatOf(GUID.PixelFormat32bppBGRA));
    if (conversionOf(d.format, target.guid) !== 0)
    {
        throw new CodecError(WINCODEC.UNSUPPORTEDPIXELFORMAT, `a source of format ${d.format}`);
    }
    const area = { x: 0, y: 0, width: d.width, height: d.height };
    if (!work && formatOf(d.format) === target && source.copy)
    {
        return source.copy(thread, area);
    }
    return convertedSource(source, target, null).copy(thread, area, work);
}
