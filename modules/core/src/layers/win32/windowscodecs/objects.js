/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { editRecords } from '../../../system/records.js';
/**
 * WIC's objects: the imaging factory and what it makes - decoders and their
 * frames, bitmaps and their locks, palettes, format converters, scalers,
 * clippers, flip-rotators, streams and colour contexts. Every bitmap source
 * among them is a Source (sources.js); a source, stream or palette the
 * program implemented is reached through its vtable.
 *
 * A bitmap's pixels live in guest memory, since its lock hands out a pointer
 * into them. A decoder reads its whole stream when initialized and decodes
 * every frame then (frames.js); what Windows defers to CopyPixels it does at
 * once, which changes nothing a program can observe but when the work is
 * done. Encoders are `encoders.js`'s. Metadata readers and writers and colour transforms are not
 * provided: refused with the HRESULT Windows gives for a component it does
 * not have, and said through the divergence reporter.
 */

import { CodecError, CONTAINERS, WINCODEC, decodeContainer, sniff } from './frames.js';
import { defaultConverts, formatOf, rowBytes } from './formats.js';
import { writePacked } from '../common/packed.js';
import { GUID, INTERFACES } from './layout.js';
import { PALETTE_TYPE, predefinedPalette } from './palettes.js';
import { rowsOf } from '../images-rust/rows.js';
import { PixelWork, bgraOf, checkedRect, clippedSource, conversionOf, convertedSource,
    flippedSource, guestSource, heldSource, overlappingRows, scaledSource,
    withBlock } from './sources.js';
import { E_INVALIDARG, E_NOTIMPL, E_OUTOFMEMORY, S_OK, createKit } from './kit.js';
import { createEncoders, writes } from './encoders.js';
import { createInfos } from './info.js';
import { withGuestBytes } from '../common/guest.js';
import { lowDword, wholeAddress } from '../common/pointers.js';
import { statstgLayout, writeStreamStat } from '../common/statstg.js';
import { keepBlock } from '../common/kept.js';
import { NO_ROOM, readIntoHeap, withBytes, withFile } from '../kernel32/vfs.js';

/** @typedef {import('./sources.js').Source} Source */
/** @typedef {import('../ole32/objects.js').ComObject} ComObject */

/** CLSIDs of objects of ours no program creates by CLSID. */
const CLSID = Object.freeze({
    BITMAP: '{B7A73A04-9D07-4E54-8C4C-C3B8E1A6E901}',
    LOCK: '{B7A73A04-9D07-4E54-8C4C-C3B8E1A6E902}',
    PALETTE: '{B7A73A04-9D07-4E54-8C4C-C3B8E1A6E903}',
    FRAME: '{B7A73A04-9D07-4E54-8C4C-C3B8E1A6E904}',
    SCALER: '{B7A73A04-9D07-4E54-8C4C-C3B8E1A6E905}',
    CLIPPER: '{B7A73A04-9D07-4E54-8C4C-C3B8E1A6E906}',
    FLIP_ROTATOR: '{B7A73A04-9D07-4E54-8C4C-C3B8E1A6E907}',
    STREAM: '{B7A73A04-9D07-4E54-8C4C-C3B8E1A6E908}',
    COLOR_CONTEXT: '{B7A73A04-9D07-4E54-8C4C-C3B8E1A6E909}',
});

/** CLSID_WICImagingFactory2, which wincodec.h's IDL names beside the first. */
const CLSID_IMAGING_FACTORY2 = '{317D06E8-5F24-433D-BDF7-79CE68D8ABC2}';

const STREAM_SEEK = Object.freeze({ SET: 0, CUR: 1, END: 2 });
const STG_E_INVALIDFUNCTION = 0x80030001 | 0;
const STG_E_MEDIUMFULL = 0x80030070 | 0;
const STG_E_ACCESSDENIED = 0x80030005 | 0;
const ERROR_FILE_NOT_FOUND = 0x80070002 | 0;
const ERROR_ARITHMETIC_OVERFLOW = 0x80070216 | 0;
const [CanDecodeAllImages, CanDecodeSomeImages] = [2, 4];
const READ_CHUNK = 0x10000;
const GENERIC_WRITE = 0x40000000;

/** @param {import('./kit.js').CodecsHost} host */
export function createCodecs(host){
    const { guest } = host;
    const STATSTG = statstgLayout(guest.pointerSize);
    const kit = createKit(host);
    const { make, hand, doubleOf, rect, method, diverge } = kit;
    const access = { guest, heap: host.heap, method };
    const thread = ()=>host.currentThread();

    /** @param {number} pointer @returns {ComObject | null} */
    const ours = pointer=>{
        const object = pointer === 0 ? null : host.objectAt(wholeAddress(pointer));
        return object && typeof object === 'object' && 'state' in object ? object : null;
    };

    // ---- holding what an object was given -------------------------------

    /**
     * A reference an object keeps on another it was handed: AddRef now, and
     * Release when it goes (lastRelease, on the program's thread).
     *
     * @typedef {{ object: ComObject | null, pointer: number }} Held
     */

    /** @param {Held[]} held @param {number} pointer @param {unknown} caller */
    const hold = async(held, pointer, caller)=>{
        const object = ours(pointer);
        if (object)
        {
            object.addRef();
        }
        else
        {
            await method(caller, pointer, 1, []);
        }
        held.push({ object, pointer });
    };

    /** @param {Held[]} held @param {unknown} caller */
    const letGo = async(held, caller)=>{
        for (const { object, pointer } of held.splice(0))
        {
            if (!object)
            {
                await method(caller, pointer, 2, []);
            }
            else if (!object.destroyed)
            {
                await kit.drop(object);
            }
        }
    };

    /** @param {Held[]} held */
    const holding = held=>({
        lastRelease: ()=>letGo(held, thread()),
        destroy: ()=>{
            // Released without the program's Release (by another object of
            // ours): what it holds of ours goes with it.
            for (const { object } of held.splice(0))
            {
                if (object && !object.destroyed)
                {
                    object.release();
                }
            }
        },
    });

    // ---- palettes --------------------------------------------------------

    /**
     * @typedef {{ type: number, colours: number[] }} PaletteState
     */

    /** @param {Source} source @param {unknown} caller @param {number} count */
    const paletteFrom = async(source, caller, count)=>{
        const work = new PixelWork(guest.run);
        try
        {
            const bgra = await bgraOf(source, caller, work);
            return rowsOf(guest.run).medianCut(bgra, count, false);
        }
        finally
        {
            work.release();
        }
    };

    // Published tables are shared by bitmaps, frames and palette objects.
    // Every Initialize replaces the table, never an entry in a published one.
    /** @returns {ComObject} */
    const makePalette = ()=>{
        /** @type {PaletteState} */
        const state = { type: PALETTE_TYPE.CUSTOM, colours: [] };
        /**
         * @param {(colours: number[]) => boolean} test
         * @returns {import('./kit.js').Method}
         */
        const answer = test=>(object, [out])=>{
            if (out === 0)
            {
                return E_INVALIDARG;
            }
            guest.set32(out, test(state.colours) ? 1 : 0);
            return S_OK;
        };
        /** @param {number} c */
        const grey = c=>((c >> 16) & 0xff) === ((c >> 8) & 0xff)
            && ((c >> 8) & 0xff) === (c & 0xff);
        return make(CLSID.PALETTE, ['IWICPalette'], {
            InitializePredefined: (object, [type, transparent])=>{
                const colours = predefinedPalette(type, transparent !== 0);
                if (!colours)
                {
                    return E_INVALIDARG;
                }
                state.type = type;
                state.colours = colours;
                return S_OK;
            },
            InitializeCustom: (object, [colours, count])=>{
                if (colours === 0 && count !== 0)
                {
                    return E_INVALIDARG;
                }
                state.type = PALETTE_TYPE.CUSTOM;
                state.colours = Array.from({ length: count }, (_, i)=>guest.u32(colours + i * 4));
                return S_OK;
            },
            InitializeFromBitmap: async(object, [source, count, transparent])=>{
                if (source === 0 || count < 2 || count > 256)
                {
                    return E_INVALIDARG;
                }
                const colours = await paletteFrom(sourceAt(source), thread(),
                    count - (transparent ? 1 : 0));
                if (transparent)
                {
                    colours.push(0);
                }
                state.type = PALETTE_TYPE.CUSTOM;
                state.colours = colours;
                return S_OK;
            },
            InitializeFromPalette: async(object, [palette])=>{
                if (palette === 0)
                {
                    return E_INVALIDARG;
                }
                const other = await paletteOf(palette, thread());
                state.type = other.type;
                state.colours = other.colours;
                return S_OK;
            },
            GetType: (object, [out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                guest.set32(out, state.type);
                return S_OK;
            },
            GetColorCount: (object, [out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                guest.set32(out, state.colours.length);
                return S_OK;
            },
            GetColors: (object, [count, colours, actual])=>{
                if (colours === 0 || actual === 0)
                {
                    return E_INVALIDARG;
                }
                const given = Math.min(count >>> 0, state.colours.length);
                for (let i = 0; i < given; i++)
                {
                    guest.set32(colours + i * 4, state.colours[i]);
                }
                guest.set32(actual, given);
                return S_OK;
            },
            IsBlackWhite: answer(colours=>state.type === PALETTE_TYPE.FIXED_BW
                || (state.type === PALETTE_TYPE.CUSTOM && colours.length === 2
                    && colours.includes(0xff000000) && colours.includes(0xffffffff))),
            IsGrayscale: answer(colours=>colours.length > 0 && colours.every(grey)),
            HasAlpha: answer(colours=>colours.some(c=>(c >>> 24) !== 0xff)),
        }, state);
    };

    /**
     * A palette's type and colours, of ours or the program's (GetType 7,
     * GetColorCount 8, GetColors 9).
     *
     * @param {number} pointer @param {unknown} caller
     * @returns {Promise<PaletteState>}
     */
    const paletteOf = async(pointer, caller)=>{
        const object = ours(pointer);
        if (object?.state && Array.isArray(object.state.colours))
        {
            return { type: object.state.type, colours: object.state.colours };
        }
        return withBlock(access, 8 + 256 * 4, async at=>{
            await method(caller, pointer, 7, [at]);
            await method(caller, pointer, 8, [at + 4]);
            const type = guest.u32(at);
            const count = Math.min(256, guest.u32(at + 4));
            await method(caller, pointer, 9, [count, at + 8, at + 4]);
            const got = Math.min(count, guest.u32(at + 4));
            return { type,
                colours: Array.from({ length: got }, (_, i)=>guest.u32(at + 8 + i * 4)) };
        });
    };

    /**
     * Puts colours into a palette the caller handed over (CopyPalette).
     *
     * @param {number} pointer @param {number[]} colours @param {unknown} caller
     */
    const fillPalette = async(pointer, colours, caller)=>{
        const object = ours(pointer);
        if (object?.state && Array.isArray(object.state.colours))
        {
            object.state.type = PALETTE_TYPE.CUSTOM;
            object.state.colours = colours;
            return S_OK;
        }
        return withBlock(access, Math.max(4, colours.length * 4), async at=>{
            guest.set32s(at, colours);
            return method(caller, pointer, 4, [at, colours.length]);
        });
    };

    /** A palette of ours published for a guest source's CopyPalette. @param {unknown} caller */
    const scratchPalette = async caller=>{
        void caller;
        const object = makePalette();
        try
        {
            const pointer = host.vtables.publish(object, INTERFACES.IWICPalette.iid);
            if (!pointer)
            {
                throw new CodecError(E_OUTOFMEMORY, 'no memory for a palette interface');
            }
            return { pointer, colours: ()=>/** @type {PaletteState} */ (object.state).colours,
                done: ()=>void object.release() };
        }
        catch (e){
            object.release();
            throw e;
        }
    };

    // ---- sources -----------------------------------------------------------

    /**
     * The Source behind a pointer: one of ours, or the program's own.
     *
     * @param {number} pointer
     * @returns {Source}
     */
    const sourceAt = pointer=>{
        if (pointer === 0)
        {
            throw new CodecError(E_INVALIDARG, 'no source');
        }
        const object = ours(pointer);
        if (object?.state?.source)
        {
            return /** @type {{ source: Source }} */ (object.state).source;
        }
        if (object?.state && 'source' in object.state)
        {
            throw new CodecError(WINCODEC.NOTINITIALIZED, 'a source not initialized');
        }
        return guestSource(access, pointer, scratchPalette);
    };

    /**
     * Copy directly from a decoded frame or an owned bitmap. Order writes
     * to preserve unread rows even when the two pitches differ.
     *
     * @param {Source} source @param {unknown} caller
     * @param {import('./sources.js').Rect} r @param {import('./formats.js').PixelFormat} format
     * @param {number} buffer @param {number} stride @param {boolean} [fresh]
     */
    const copyPixels = async(source, caller, r, format, buffer, stride, fresh = false)=>{
        if (fresh && source.writeFresh)
        {
            return source.writeFresh(caller, r, buffer, stride);
        }
        const row = rowBytes(format, r.width);
        if (source.writeTo && await source.writeTo(caller, r, access, buffer, stride, row))
        {
            return;
        }
        const direct = source.rows?.(r, 'bits');
        const shift = direct?.shift ?? 0;
        const bits = direct?.bits ?? row * 8;
        const input = Math.ceil((shift + bits) / 8);
        const packed = stride === row && direct?.stride === row;
        const mapped = !fresh && direct?.mapped;
        if (direct && !direct.bytes && !mapped && !shift && (packed || r.height === 1))
        {
            guest.copy(buffer, direct.offset, row * r.height);
            return;
        }
        const bytes = direct?.bytes;
        let offset = direct?.offset ?? 0;
        const pitch = direct?.stride ?? row;
        const overlap = direct && !bytes && buffer < offset + pitch * (r.height - 1) + input
            && offset < buffer + stride * (r.height - 1) + row;
        if (!direct || mapped || (overlap && pitch < input))
        {
            const same = convertedSource(source, format, null);
            await same.writeTo(caller, r, access, buffer, stride, row);
            return;
        }
        if (shift || overlap)
        {
            /** @param {number} y */
            const visit = y=>{
                const at = offset + y * pitch;
                if (shift)
                {
                    writePacked(guest, bytes ? bytes.subarray(at, at + input) : at,
                        shift, buffer + y * stride, 0, bits, false);
                }
                else
                {
                    guest.copy(buffer + y * stride, at, row);
                }
            };
            if (overlap)
            {
                overlappingRows(r.height, offset + input, pitch, buffer + row, stride, visit);
            }
            else
            {
                for (let y = 0; y < r.height; y++)
                {
                    visit(y);
                }
            }
            return;
        }
        if (bytes && stride === row && pitch === row)
        {
            guest.setBytes(buffer, bytes.subarray(offset, offset + row * r.height));
            return;
        }
        for (let y = 0; y < r.height; y++, offset += pitch)
        {
            if (bytes)
            {
                guest.setBytes(buffer + y * stride, bytes.subarray(offset, offset + row));
            }
            else
            {
                guest.copy(buffer + y * stride, offset, row);
            }
        }
    };

    /**
     * IWICBitmapSource's five methods over `state.source`, null until the
     * object is initialized (WINCODEC_ERR_NOTINITIALIZED).
     *
     * @param {{ source: Source | null }} state
     * @param {number} [unready]  what a method answers before Initialize
     * @returns {Record<string, import('./kit.js').Method>}
     */
    const sourceMethods = (state, unready = WINCODEC.NOTINITIALIZED)=>{
        const live = ()=>{
            if (!state.source)
            {
                throw new CodecError(unready, 'not initialized');
            }
            return state.source;
        };
        return {
            GetSize: async(object, [width, height])=>{
                if (width === 0 || height === 0)
                {
                    return E_INVALIDARG;
                }
                const d = await live().describe(thread());
                guest.set32(width, d.width);
                guest.set32(height, d.height);
                return S_OK;
            },
            GetPixelFormat: async(object, [out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                guest.setGuid(out, (await live().describe(thread())).format);
                return S_OK;
            },
            GetResolution: async(object, [x, y])=>{
                if (x === 0 || y === 0)
                {
                    return E_INVALIDARG;
                }
                const d = await live().describe(thread());
                guest.setF64(x, d.dpiX);
                guest.setF64(y, d.dpiY);
                return S_OK;
            },
            CopyPalette: async(object, [palette])=>{
                if (palette === 0)
                {
                    return E_INVALIDARG;
                }
                const caller = thread();
                const colours = await live().palette(caller);
                if (!colours)
                {
                    return WINCODEC.PALETTEUNAVAILABLE;
                }
                return fillPalette(palette, colours, caller);
            },
            CopyPixels: async(object, [area, stride, size, buffer])=>{
                const caller = thread();
                const source = live();
                const d = await source.describe(caller);
                const r = checkedRect(d, rect(area));
                const f = formatOf(d.format);
                if (!f)
                {
                    return WINCODEC.UNSUPPORTEDPIXELFORMAT;
                }
                const row = rowBytes(f, r.width);
                if (buffer === 0 || stride < row)
                {
                    return E_INVALIDARG;
                }
                if (r.height > 0 && size < stride * (r.height - 1) + row)
                {
                    return E_INVALIDARG;
                }
                if (r.width === 0 || r.height === 0)
                {
                    return S_OK;
                }
                await copyPixels(source, caller, r, f, wholeAddress(buffer), stride);
                return S_OK;
            },
        };
    };

    // ---- bitmaps -------------------------------------------------------------

    /** @param {number} address */
    const releaseSection = address=>{
        if (host.unmapSection?.(address) === 0)
        {
            host.divergence?.('WICCreateBitmapFromSection', 'could not release section view',
                'loss');
        }
    };

    /**
     * A bitmap over guest memory: its own block, or a section's view.
     *
     * @param {number} width @param {number} height @param {import('./formats.js').PixelFormat} f
     * @param {{ address?: number, stride?: number, palette?: number[] | null,
     *     pixels?: import('./kit.js').HeldPixels, dpi?: [number, number] }} [options]
     */
    const makeBitmap = (width, height, f, options = {})=>{
        const stride = options.stride ?? Math.ceil(width * f.bpp / 32) * 4;
        const pixels = options.pixels;
        const mapped = options.address !== undefined;
        const fresh = !mapped && !pixels;
        const address = wholeAddress(fresh ? host.heap.allocate(Math.max(4, stride * height))
            : pixels?.at ?? options.address ?? 0);
        if (address === 0)
        {
            throw new CodecError(E_OUTOFMEMORY, 'no memory for a bitmap');
        }
        if (fresh)
        {
            try
            {
                guest.fill(address, 0, stride * height);
            }
            catch (e){
                host.heap.free(address);
                throw e;
            }
        }
        /**
         * @type {{ width: number, height: number, format: import('./formats.js').PixelFormat,
         *     stride: number, address: number, palette: number[] | null, dpi: number[],
         *     readers: number, writer: boolean, source: Source | null }}
         */
        const state = { width, height, format: f, stride, address,
            palette: options.palette ?? null, dpi: options.dpi ?? [0, 0],
            readers: 0, writer: false, source: null };
        state.source = {
            describe: async()=>({ width, height, format: f.guid, dpiX: state.dpi[0],
                dpiY: state.dpi[1] }),
            palette: async()=>state.palette,
            rows: (r, mode)=>{
                const bit = r.x * f.bpp;
                if (bit % 8 !== 0 && mode !== 'bits')
                {
                    return null;
                }
                const offset = address + r.y * stride + Math.floor(bit / 8);
                return { bytes: null, guest, offset, stride, shift: bit & 7,
                    bits: r.width * f.bpp, mapped };
            },
        };
        return make(CLSID.BITMAP, ['IWICBitmap'], {
            ...sourceMethods(state),
            Lock: (object, [area, flags, out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                const r = checkedRect({ width, height, format: f.guid, dpiX: 0, dpiY: 0 },
                    rect(area));
                if (r.width === 0 || r.height === 0 || (flags & 3) === 0)
                {
                    return E_INVALIDARG;
                }
                if (state.writer || ((flags & 2) && state.readers > 0))
                {
                    return WINCODEC.ALREADYLOCKED;
                }
                if (flags & 2)
                {
                    state.writer = true;
                }
                else
                {
                    state.readers++;
                }
                object.addRef();
                const lock = makeLock(state, r, (flags & 2) !== 0, ()=>{
                    if (flags & 2)
                    {
                        state.writer = false;
                    }
                    else
                    {
                        state.readers--;
                    }
                    object.release();
                });
                return hand(lock, 'IWICBitmapLock', out);
            },
            SetPalette: async(object, [palette])=>{
                if (palette === 0)
                {
                    return E_INVALIDARG;
                }
                state.palette = (await paletteOf(palette, thread())).colours;
                return S_OK;
            },
            SetResolution: (object, [xl, xh, yl, yh])=>{
                state.dpi = [doubleOf(xl, xh), doubleOf(yl, yh)];
                return S_OK;
            },
        }, state, { destroy: ()=>{
            if (pixels)
            {
                pixels.free();
            }
            else if (mapped)
            {
                releaseSection(address);
            }
            else
            {
                host.heap.free(address);
            }
        } });
    };

    /**
     * A lock on a rectangle of a bitmap: where its rows start in guest memory.
     *
     * @param {{ address: number, stride: number,
     *     format: import('./formats.js').PixelFormat }} bitmap
     * @param {import('./sources.js').Rect} r @param {boolean} write @param {() => void} unlock
     */
    const makeLock = (bitmap, r, write, unlock)=>{
        void write;
        const { stride, format: f } = bitmap;
        const first = bitmap.address + r.y * stride + Math.floor(r.x * f.bpp / 8);
        const size = stride * (r.height - 1) + Math.ceil(((r.x * f.bpp) % 8 + r.width * f.bpp) / 8);
        return make(CLSID.LOCK, ['IWICBitmapLock'], {
            GetSize: (object, [width, height])=>{
                if (width === 0 || height === 0)
                {
                    return E_INVALIDARG;
                }
                guest.set32(width, r.width);
                guest.set32(height, r.height);
                return S_OK;
            },
            GetStride: (object, [out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                guest.set32(out, stride);
                return S_OK;
            },
            GetDataPointer: (object, [bytes, data])=>{
                if (bytes === 0 || data === 0)
                {
                    return E_INVALIDARG;
                }
                guest.set32(bytes, size);
                guest.setPtr(data, first);
                return S_OK;
            },
            GetPixelFormat: (object, [out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                guest.setGuid(out, f.guid);
                return S_OK;
            },
        }, null, { destroy: unlock });
    };

    /**
     * A bitmap holding a copy of a source's rectangle and its palette.
     *
     * @param {Source} source @param {import('./sources.js').Rect | null} area
     * @param {unknown} caller
     */
    const bitmapFrom = async(source, area, caller)=>{
        const d = await source.describe(caller);
        const f = formatOf(d.format);
        if (!f)
        {
            throw new CodecError(WINCODEC.UNSUPPORTEDPIXELFORMAT, `a source of format ${d.format}`);
        }
        const r = area ?? { x: 0, y: 0, width: d.width, height: d.height };
        const palette = await source.palette(caller).catch(()=>null);
        const bitmap = makeBitmap(r.width, r.height, f, { palette, dpi: [d.dpiX, d.dpiY] });
        const state = /** @type {{ address: number, stride: number }} */ (bitmap.state);
        if (r.width > 0 && r.height > 0)
        {
            try
            {
                await copyPixels(source, caller, r, f, state.address, state.stride, true);
            }
            catch (e){
                bitmap.release();
                throw e;
            }
        }
        return bitmap;
    };

    // ---- transforms ---------------------------------------------------------

    /**
     * An object that is a source once Initialize gives it one.
     *
     * @param {string} clsid @param {string} name
     * @param {(state: { source: Source | null, held: Held[], palette: number[] | null,
     *     sourcePointer: number }, args: number[]) => Promise<number>} initialize
     * @param {Record<string, import('./kit.js').Method> |
     *     ((state: { source: Source | null, palette: number[] | null,
     *     sourcePointer: number }) => Record<string, import('./kit.js').Method>)} [more]
     * @param {number} [unready]
     */
    const makeTransform = (clsid, name, initialize, more = {}, unready = undefined)=>{
        /**
         * @type {{ source: Source | null, held: Held[], palette: number[] | null,
         *     sourcePointer: number }}
         */
        const state = { source: null, held: [], palette: null, sourcePointer: 0 };
        return make(clsid, [name], {
            ...sourceMethods(state, unready),
            Initialize: async(object, args)=>{
                if (state.source)
                {
                    return WINCODEC.WRONGSTATE;
                }
                return initialize(state, args);
            },
            ...(typeof more === 'function' ? more(state) : more),
        }, state, holding(state.held));
    };

    /** A format converter, for the factory and CLSID_WICDefaultFormatConverter. */
    const makeConverter = ()=>makeTransform(GUID.CLSID_DefaultFormatConverter,
        'IWICFormatConverter', async(state, [source, format, dither, palette, , , translate])=>{
            void dither;
            if (source === 0 || format === 0)
            {
                return E_INVALIDARG;
            }
            const caller = thread();
            const from = sourceAt(source);
            const target = guest.guid(format);
            const d = await from.describe(caller);
            const hr = conversionOf(d.format, target);
            if (hr !== S_OK)
            {
                return hr;
            }
            const to = /** @type {import('./formats.js').PixelFormat} */ (formatOf(target));
            /** @type {number[] | null} */
            let colours = null;
            if (to.indexed)
            {
                if (palette !== 0)
                {
                    colours = (await paletteOf(palette, caller)).colours;
                }
                else if (translate === PALETTE_TYPE.MEDIAN_CUT)
                {
                    colours = await paletteFrom(from, caller, 1 << Math.min(8, to.bpp));
                }
                else
                {
                    // A predefined palette the format has no room for is
                    // refused, as a custom one with none given is.
                    colours = predefinedPalette(translate, false);
                    if (!colours || colours.length > 1 << to.bpp)
                    {
                        return E_INVALIDARG;
                    }
                }
            }
            await hold(state.held, source, caller);
            state.sourcePointer = source;
            state.palette = colours;
            // Owned bitmaps and frames keep their format. An identity
            // conversion changes at most the palette, never the pixels.
            state.source = from.rows && d.format === to.guid && !from.prepare
                ? { ...from, palette: async()=>colours }
                : convertedSource(from, to, colours);
            return S_OK;
        }, state=>({
            // To a format with no palette, the source's own CopyPalette
            // answers, its HRESULT as it gives it.
            CopyPalette: async(object, [palette])=>{
                if (!state.source)
                {
                    return WINCODEC.WRONGSTATE;
                }
                if (palette === 0)
                {
                    return E_INVALIDARG;
                }
                const caller = thread();
                if (state.palette)
                {
                    return fillPalette(palette, state.palette, caller);
                }
                const pointer = state.sourcePointer;
                const inner = ours(pointer);
                const copy = inner?.interfaceFor(INTERFACES.IWICBitmapSource.iid)
                    ?.methods.find(m=>m.name === 'CopyPalette');
                return inner && copy?.invoke ? copy.invoke(inner, [palette])
                    : method(caller, pointer, 6, [palette]);
            },
            CanConvert: (object, [from, to, out])=>{
                if (from === 0 || to === 0 || out === 0)
                {
                    return E_INVALIDARG;
                }
                const can = defaultConverts(formatOf(guest.guid(from)), formatOf(guest.guid(to)));
                guest.set32(out, can ? 1 : 0);
                return can ? S_OK : WINCODEC.UNSUPPORTEDPIXELFORMAT;
            },
        }), WINCODEC.WRONGSTATE);

    const makeScaler = ()=>makeTransform(CLSID.SCALER, 'IWICBitmapScaler',
        async(state, [source, width, height, mode])=>{
            if (source === 0 || width === 0 || height === 0)
            {
                return E_INVALIDARG;
            }
            const caller = thread();
            const from = sourceAt(source);
            await from.describe(caller);
            await hold(state.held, source, caller);
            state.source = scaledSource(from, width, height, mode);
            return S_OK;
        });

    const makeClipper = ()=>makeTransform(CLSID.CLIPPER, 'IWICBitmapClipper',
        async(state, [source, area])=>{
            if (source === 0 || area === 0)
            {
                return E_INVALIDARG;
            }
            const caller = thread();
            const from = sourceAt(source);
            const clip = checkedRect(await from.describe(caller), rect(area));
            await hold(state.held, source, caller);
            state.source = clippedSource(from, clip);
            return S_OK;
        });

    const makeFlipRotator = ()=>makeTransform(CLSID.FLIP_ROTATOR, 'IWICBitmapFlipRotator',
        async(state, [source, options])=>{
            if (source === 0)
            {
                return E_INVALIDARG;
            }
            const caller = thread();
            const from = sourceAt(source);
            await from.describe(caller);
            await hold(state.held, source, caller);
            state.source = flippedSource(from, options);
            return S_OK;
        });

    // ---- streams --------------------------------------------------------------

    /**
     * What an IWICStream reads and writes: memory, a file's bytes, another
     * IStream or a region of one.
     *
     * @typedef {Object} StreamBody
     * @property {number} [address]  First byte of a stream over the caller's memory.
     * @property {number} [length]  Bytes available synchronously from that address.
     * @property {(caller: unknown) => Promise<number>} size
     * @property {{node: unknown, offset: number}} [file]
     * @property {(caller: unknown, at: number, length: number, out: number,
     *     privateBlock?: boolean) => number | Promise<number>} readInto
     * @property {(caller: unknown, at: number, source: number, count: number) => Promise<number>}
     *     write  Consume the guest range before the first callback.
     * @property {(caller: unknown) => Promise<void>} [rewind]
     *     back to the start, where a decoder that read it all leaves a stream of
     *     the program's (Wine's pngformat test asks it be short of the end)
     */

    /**
     * The bytes of a stream of the program's (IStream: Read 3, Seek 5, Stat 12).
     *
     * @param {number} pointer
     * @returns {StreamBody}
     */
    const guestStreamBody = pointer=>({
        size: caller=>withBlock(access, STATSTG.SIZE_OF, async at=>{
            const hr = await method(caller, pointer, 12, [at, 1]);
            if (hr < 0)
            {
                throw new CodecError(hr, 'IStream::Stat');
            }
            return guest.u32(at + STATSTG.SIZE) + guest.u32(at + STATSTG.SIZE + 4) * 0x100000000;
        }),
        readInto: (caller, at, length, out, privateBlock)=>withBlock(access,
            privateBlock ? 4 : 16 + length, async block=>{
                const seek = await method(caller, pointer, 5, [at >>> 0,
                    Math.floor(at / 0x100000000), STREAM_SEEK.SET, 0]);
                if (seek < 0)
                {
                    throw new CodecError(seek, 'IStream::Seek');
                }
                // Failed reads must not publish bytes into the application's
                // buffer. A decoder owns its destination until it succeeds.
                const target = privateBlock ? out : block + 16;
                if (privateBlock)
                {
                    guest.fill(target, 0, length);
                }
                const hr = await method(caller, pointer, 3, [target, length, block]);
                if (hr < 0)
                {
                    throw new CodecError(hr, 'IStream::Read');
                }
                const read = Math.min(length, guest.u32(block));
                if (!privateBlock && read)
                {
                    guest.copy(out, target, read, true);
                }
                return read;
            }),
        write: (caller, at, source, count)=>withBlock(access, 16 + count, async block=>{
            // Seek can run application code and change the source.
            guest.copy(block + 16, source, count, true);
            await method(caller, pointer, 5, [at >>> 0, Math.floor(at / 0x100000000),
                STREAM_SEEK.SET, 0]);
            const hr = await method(caller, pointer, 4, [block + 16, count, block]);
            if (hr < 0)
            {
                throw new CodecError(hr, 'IStream::Write');
            }
            return guest.u32(block);
        }),
        rewind: async caller=>{
            await method(caller, pointer, 5, [0, 0, STREAM_SEEK.SET, 0]);
        },
    });

    /** @param {number} address @param {number} length @returns {StreamBody} */
    const memoryBody = (address, length)=>({
        address, length,
        size: async()=>length,
        readInto: (_, at, count, out)=>{
            const size = Math.max(0, Math.min(count, length - at));
            if (size)
            {
                guest.copy(out, address + at, size, true);
            }
            return size;
        },
        write: async(_, at, source, count)=>{
            // Memory takes a write whole or not at all, a region's over it too.
            if (at + count > length)
            {
                throw new CodecError(STG_E_MEDIUMFULL, 'a write past the end of memory');
            }
            guest.copy(address + at, source, count, true);
            return count;
        },
    });

    /**
     * A file of the volume, held open and read where it lies a Read at a
     * time, as a file stream reads it.
     *
     * @param {any} node @param {number} size @param {boolean} [writable]
     * @returns {StreamBody}
     */
    const fileBody = (node, size, writable = false)=>({
        size: async()=>size,
        file: { node, offset: 0 },
        readInto: async(_, at, count, out)=>{
            if (at >= size)
            {
                return 0;
            }
            const result = await withBytes(host.files, access, node, at, Math.min(count, size - at),
                bytes=>{
                    guest.setBytes(out, bytes);
                    return bytes.length;
                });
            if (result === NO_ROOM)
            {
                throw new CodecError(E_OUTOFMEMORY, 'no room for a file read');
            }
            return result;
        },
        write: async(_, at, source, count)=>{
            if (!writable)
            {
                throw new CodecError(STG_E_ACCESSDENIED, 'a file stream opened for reading');
            }
            const written = withGuestBytes(guest, source, count,
                bytes=>host.files.write(node, at, bytes));
            size = Math.max(size, at + written);
            return written;
        },
    });

    /** @param {StreamBody} inner @param {number} offset @param {number} limit @returns {StreamBody} */
    const regionBody = (inner, offset, limit)=>({
        address: inner.address === undefined ? undefined : inner.address + offset,
        length: inner.length === undefined ? undefined : Math.max(0, Math.min(limit,
            inner.length - offset)),
        size: async caller=>Math.max(0, Math.min(limit, await inner.size(caller) - offset)),
        file: inner.file && { node: inner.file.node, offset: inner.file.offset + offset },
        readInto: (caller, at, count, out, privateBlock)=>(at >= limit ? 0
            : inner.readInto(caller, offset + at, Math.min(count, limit - at), out, privateBlock)),
        write: (caller, at, source, count)=>(at >= limit ? Promise.resolve(0)
            : inner.write(caller, offset + at, source, Math.min(count, limit - at))),
    });

    /**
     * Decode synchronously over bounded memory or a file range. A guest
     * IStream fills the decoder's private block across one or more calls.
     *
     * @template T
     * @param {number} pointer @param {unknown} caller @param {(bytes: Uint8Array) => T} use
     * @returns {Promise<T>}
     */
    const withStreamBytes = async(pointer, caller, use)=>{
        const object = ours(pointer);
        if (object?.state && 'body' in object.state && !object.state.body)
        {
            throw new CodecError(WINCODEC.NOTINITIALIZED, 'a stream not initialized');
        }
        /** @type {StreamBody} */
        const body = object?.state?.body ?? guestStreamBody(pointer);
        if (body.address !== undefined && body.length !== undefined)
        {
            return withGuestBytes(guest, body.address, body.length, use);
        }
        const size = await body.size(caller);
        if (body.file)
        {
            const result = await withBytes(host.files, access, body.file.node, body.file.offset,
                size, use);
            if (result === NO_ROOM)
            {
                throw new CodecError(E_OUTOFMEMORY, 'no room to decode a file');
            }
            return result;
        }
        const block = host.heap.allocate(Math.max(1, size));
        if (block === 0)
        {
            throw new CodecError(E_OUTOFMEMORY, 'no room in the heap for a stream');
        }
        try
        {
            let total = 0;
            while (total < size)
            {
                const count = await body.readInto(caller, total, Math.min(READ_CHUNK, size - total),
                    block + total, true);
                if (!count)
                {
                    break;
                }
                total += count;
            }
            await body.rewind?.(caller);
            return withGuestBytes(guest, block, total, use);
        }
        finally
        {
            host.heap.free(block);
        }
    };

    /**
     * An IWICStream. Over memory, a file's bytes or a region of another
     * stream it keeps its own position; over a whole IStream it is that
     * stream, every IStream method passed on. Memory refuses a seek past its
     * end with E_INVALIDARG, and one whose position does not fit 32 bits
     * (before the start, as an unsigned number) with
     * HRESULT_FROM_WIN32(ERROR_ARITHMETIC_OVERFLOW); a region refuses either
     * with WINCODEC_ERR_VALUEOUTOFRANGE. Memory refuses a write that does
     * not fit whole, a region writes what fits (Wine's stream test).
     */
    const makeStream = ()=>{
        /**
         * @type {{ body: StreamBody | null, position: number,
         *     kind: '' | 'memory' | 'file' | 'written' | 'region' | 'istream', inner: number }}
         */
        const state = { body: null, position: 0, kind: '', inner: 0 };
        /** @type {Held[]} */
        const held = [];
        /** The file a stream over one holds open until the stream goes. @type {any} */
        let opened = null;
        const closeFile = ()=>{
            if (opened)
            {
                host.files.close(opened);
                opened = null;
            }
        };
        const live = ()=>{
            if (!state.body)
            {
                throw new CodecError(WINCODEC.NOTINITIALIZED, 'a stream not initialized');
            }
            return state.body;
        };
        /**
         * @param {typeof state.kind} kind @param {StreamBody} body @param {number} [inner]
         */
        const start = (kind, body, inner = 0)=>{
            if (state.body)
            {
                return WINCODEC.WRONGSTATE;
            }
            Object.assign(state, { kind, body, inner, position: 0 });
            return S_OK;
        };
        /**
         * An IStream method: passed on to the stream this one is, or this one's.
         *
         * @param {string} name @param {number} slot @param {import('./kit.js').Method} fn
         * @returns {import('./kit.js').Method}
         */
        const own = (name, slot, fn)=>(object, args)=>{
            live();
            if (state.kind !== 'istream')
            {
                return fn(object, args);
            }
            const inner = ours(state.inner);
            const passed = inner?.interfaceFor(INTERFACES.IStream.iid)?.methods
                .find(m=>m.name === name);
            return inner && passed?.invoke ? passed.invoke(inner, args)
                : method(thread(), state.inner, slot, args);
        };
        const refused = ()=>E_NOTIMPL;
        return make(CLSID.STREAM, ['IWICStream'], {
            Read: own('Read', 3, async(object, [buffer, count, done])=>{
                if (buffer === 0)
                {
                    return E_INVALIDARG;
                }
                const body = live();
                const read = count ? body.readInto(thread(), state.position, count,
                    wholeAddress(buffer)) : 0;
                const length = typeof read === 'number' ? read : await read;
                state.position += length;
                if (done !== 0)
                {
                    guest.set32(done, length);
                }
                return S_OK;
            }),
            Write: own('Write', 4, async(object, [buffer, count, done])=>{
                if (buffer === 0)
                {
                    return E_INVALIDARG;
                }
                if (state.kind === 'file')
                {
                    return STG_E_ACCESSDENIED;
                }
                const body = live();
                const caller = thread();
                if (state.kind !== 'region' && state.kind !== 'written'
                    && state.position + count > await body.size(caller))
                {
                    return STG_E_MEDIUMFULL;
                }
                const written = count === 0 ? 0 : await body.write(caller, state.position,
                    wholeAddress(buffer), count);
                state.position += written;
                if (done !== 0)
                {
                    guest.set32(done, written);
                }
                return S_OK;
            }),
            Seek: own('Seek', 5, async(object, [low, high, origin, out])=>{
                const move = Number(BigInt.asIntN(64,
                    BigInt(high >>> 0) << 32n | BigInt(low >>> 0)));
                const size = await live().size(thread());
                const base = origin === STREAM_SEEK.SET ? 0 : origin === STREAM_SEEK.CUR
                    ? state.position : origin === STREAM_SEEK.END ? size : -1;
                if (base < 0)
                {
                    return STG_E_INVALIDFUNCTION;
                }
                const next = base + move;
                if (next < 0 || next > size)
                {
                    return state.kind === 'region' ? WINCODEC.VALUEOUTOFRANGE
                        : next < 0 || next >= 0x100000000 ? ERROR_ARITHMETIC_OVERFLOW
                            : E_INVALIDARG;
                }
                state.position = next;
                if (out !== 0)
                {
                    guest.set32(out, next >>> 0);
                    guest.set32(out + 4, Math.floor(next / 0x100000000));
                }
                return S_OK;
            }),
            SetSize: own('SetSize', 6, refused),
            CopyTo: own('CopyTo', 7, refused),
            Commit: own('Commit', 8, ()=>S_OK),
            Revert: own('Revert', 9, refused),
            LockRegion: own('LockRegion', 10, refused),
            UnlockRegion: own('UnlockRegion', 11, refused),
            Stat: own('Stat', 12, async(object, [out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                writeStreamStat(guest, out, await live().size(thread()));
                return S_OK;
            }),
            Clone: own('Clone', 13, refused),
            InitializeFromIStream: async(object, [stream])=>{
                if (stream === 0)
                {
                    return E_INVALIDARG;
                }
                const hr = start('istream', ours(stream)?.state?.body ?? guestStreamBody(stream),
                    stream);
                if (hr === S_OK)
                {
                    await hold(held, stream, thread());
                }
                return hr;
            },
            InitializeFromFilename: async(object, [name, mode])=>{
                if (name === 0)
                {
                    return E_INVALIDARG;
                }
                if (state.body)
                {
                    return WINCODEC.WRONGSTATE;
                }
                const path = guest.wstr(name, 260 * 2);
                if (mode & GENERIC_WRITE)
                {
                    opened = host.files.open(path, { read: true, write: true, create: true,
                        truncate: true });
                    return opened ? start('written', fileBody(opened, 0, true))
                        : ERROR_FILE_NOT_FOUND;
                }
                const entry = host.files.stat(path);
                opened = entry && !entry.isDirectory ? host.files.open(path, { read: true }) : null;
                if (!entry || !opened)
                {
                    return ERROR_FILE_NOT_FOUND;
                }
                return start('file', fileBody(opened, entry.size));
            },
            InitializeFromMemory: (object, [buffer, size])=>{
                if (buffer === 0)
                {
                    return E_INVALIDARG;
                }
                return start('memory', memoryBody(wholeAddress(buffer), size >>> 0));
            },
            InitializeFromIStreamRegion: async(object, args)=>{
                const [stream, offLow, offHigh, maxLow, maxHigh] = args;
                if (stream === 0)
                {
                    return E_INVALIDARG;
                }
                const inner = ours(stream)?.state?.body ?? guestStreamBody(stream);
                const offset = (offHigh >>> 0) * 0x100000000 + (offLow >>> 0);
                const limit = (maxHigh >>> 0) * 0x100000000 + (maxLow >>> 0);
                const hr = start('region', regionBody(inner, offset, limit));
                if (hr === S_OK)
                {
                    await hold(held, stream, thread());
                }
                return hr;
            },
        }, { held,
            get body(){
                return state.body;
            } }, (({ lastRelease, destroy })=>({
            lastRelease: ()=>{
                closeFile();
                return lastRelease();
            },
            destroy: ()=>{
                closeFile();
                destroy();
            },
        }))(holding(held)));
    };

    /** @param {ComObject} object @returns {Held[]} */
    const heldOf = object=>object.state.held;

    const { makeEncoder, optionsOf } = createEncoders({ kit, host, access, ours, thread, hold,
        holding, sourceAt, copyPixels, paletteOf, infoOf: clsid=>infos.make(clsid) });

    // ---- decoders --------------------------------------------------------------

    /**
     * A decoder for one container, Initialize not called yet or called.
     *
     * @param {import('./frames.js').Container} container
     */
    const makeDecoder = container=>{
        /** @type {{ image: import('./frames.js').DecodedImage | null, queried: boolean }} */
        const state = { image: null, queried: false };
        let initializing = false;
        /** @type {Held[]} */
        const held = [];
        /** @type {ComObject | null} */
        let decoderInfo = null;
        const live = ()=>{
            if (!state.image)
            {
                throw new CodecError(WINCODEC.WRONGSTATE, 'a decoder not initialized');
            }
            return state.image;
        };
        /** @param {Uint8Array} bytes @param {boolean} [probe] */
        const decode = (bytes, probe = false)=>{
            if (!container.decode)
            {
                diverge(`IWICBitmapDecoder (${container.name})`, 'this container is not decoded');
                throw new CodecError(WINCODEC.COMPONENTNOTFOUND, 'no decoder');
            }
            const image = decodeContainer(container, bytes, guest.run, probe);
            image.unread && !probe && diverge('IWICBitmapDecoder (Tiff)',
                `${image.frames.length} images are read, and not the next: ${image.unread}`);
            return image;
        };
        /** A file read whole, and its stream held. @param {ComObject} object
         * @param {number} stream @param {unknown} caller */
        const load = async(object, stream, caller)=>{
            initializing = true;
            let image;
            try
            {
                image = await withStreamBytes(stream, caller, decode);
                if (object.destroyed)
                {
                    return WINCODEC.WRONGSTATE;
                }
                await hold(held, stream, caller);
                if (object.destroyed)
                {
                    await letGo(held, caller);
                    return WINCODEC.WRONGSTATE;
                }
                state.image = image;
                return S_OK;
            }
            finally
            {
                if (image && image !== state.image)
                {
                    image.storage?.release();
                }
                initializing = false;
            }
        };
        const hooks = holding(held);
        const decoder = make(container.decoder, ['IWICBitmapDecoder'], {
            QueryCapability: async(object, [stream, out])=>{
                if (stream === 0 || out === 0)
                {
                    return E_INVALIDARG;
                }
                if (initializing || state.image || state.queried)
                {
                    return WINCODEC.WRONGSTATE;
                }
                // A decoder asked once is spent: Initialize after answers
                // WRONGSTATE (Wine's bmpformat test).
                state.queried = true;
                const caller = thread();
                let capability = 0;
                try
                {
                    if (container.keeps)
                    {
                        const hr = await load(object, stream, caller);
                        if (hr !== S_OK)
                        {
                            return hr;
                        }
                        capability = CanDecodeAllImages | CanDecodeSomeImages;
                    }
                    else
                    {
                        await withStreamBytes(stream, caller, bytes=>
                            decode(bytes, true).storage?.release());
                        capability = CanDecodeAllImages;
                    }
                }
                catch (e){
                    if (!(e instanceof CodecError))
                    {
                        throw e;
                    }
                }
                guest.set32(out, capability);
                return S_OK;
            },
            Initialize: (object, [stream])=>(stream === 0 ? E_INVALIDARG
                : initializing || state.image || state.queried ? WINCODEC.WRONGSTATE
                    : load(object, stream, thread())),
            GetContainerFormat: (object, [out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                guest.setGuid(out, container.guid);
                return S_OK;
            },
            GetDecoderInfo: (object, [out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                // One info a decoder, handed out again each time it is asked.
                if (!decoderInfo || decoderInfo.destroyed)
                {
                    decoderInfo = infos.make(container.decoder);
                    if (!decoderInfo)
                    {
                        return WINCODEC.COMPONENTNOTFOUND;
                    }
                }
                else
                {
                    decoderInfo.addRef();
                }
                return hand(decoderInfo, 'IWICBitmapDecoderInfo', out);
            },
            CopyPalette: async(object, [palette])=>{
                if (palette === 0)
                {
                    return E_INVALIDARG;
                }
                if (!state.image && container.name !== 'Gif')
                {
                    return WINCODEC.PALETTEUNAVAILABLE;
                }
                const image = live();
                return image.palette ? fillPalette(palette, image.palette, thread())
                    : WINCODEC.PALETTEUNAVAILABLE;
            },
            GetMetadataQueryReader: (object, [out])=>{
                if (out !== 0)
                {
                    guest.setPtr(out, 0);
                }
                diverge('IWICBitmapDecoder::GetMetadataQueryReader', 'metadata is not read');
                return WINCODEC.UNSUPPORTEDOPERATION;
            },
            GetPreview: (object, [out])=>{
                if (out !== 0)
                {
                    guest.setPtr(out, 0);
                }
                return WINCODEC.UNSUPPORTEDOPERATION;
            },
            GetColorContexts: ()=>WINCODEC.UNSUPPORTEDOPERATION,
            GetThumbnail: (object, [out])=>{
                if (out !== 0)
                {
                    guest.setPtr(out, 0);
                }
                return WINCODEC.CODECNOTHUMBNAIL;
            },
            GetFrameCount: (object, [out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                guest.set32(out, container.keeps ? state.image?.frames.length ?? 0
                    : live().frames.length);
                return S_OK;
            },
            GetFrame: (object, [index, out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                const frames = container.keeps ? state.image?.frames ?? [] : live().frames;
                if (index >>> 0 >= frames.length)
                {
                    guest.setPtr(out, 0);
                    // A container of several frames says the one asked for is
                    // missing; one of a single frame calls the index wrong.
                    return container.multiframe ? WINCODEC.FRAMEMISSING : E_INVALIDARG;
                }
                return handFrame(frames[index >>> 0], object, container,
                    'IWICBitmapFrameDecode', out);
            },
        }, { ...state, held,
            get image(){
                return state.image;
            },
            set image(value){
                state.image = value;
            } }, { lastRelease: hooks.lastRelease, destroy: ()=>{
            state.image?.storage?.release();
            state.image = null;
            hooks.destroy();
        } });
        return decoder;
    };

    /**
     * A decoded frame, keeping its decoder alive as Windows' frames do.
     *
     * @param {import('./frames.js').DecodedFrame} frame @param {ComObject} owner
     * @param {import('./frames.js').Container} container
     * @param {string} name @param {number} destination
     */
    const handFrame = (frame, owner, container, name, destination)=>{
        const stride = rowBytes(frame.format, frame.width);
        const state = { source: heldSource({ width: frame.width, height: frame.height,
            format: frame.format.guid, dpiX: frame.dpiX, dpiY: frame.dpiY },
        ()=>frame.palette, ()=>({ bytes: frame.pixels, stride })) };
        const result = make(CLSID.FRAME, ['IWICBitmapFrameDecode'], {
            ...sourceMethods(state),
            GetMetadataQueryReader: (object, [out])=>{
                if (out !== 0)
                {
                    guest.setPtr(out, 0);
                }
                diverge('IWICBitmapFrameDecode::GetMetadataQueryReader', 'metadata is not read');
                return WINCODEC.UNSUPPORTEDOPERATION;
            },
            GetColorContexts: (object, [count, contexts, actual])=>{
                void count;
                void contexts;
                if (container.name === 'Bmp')
                {
                    return WINCODEC.UNSUPPORTEDOPERATION;
                }
                if (actual === 0)
                {
                    return E_INVALIDARG;
                }
                guest.set32(actual, 0);
                return S_OK;
            },
            GetThumbnail: (object, [out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                if (container.name === 'Ico')
                {
                    // An icon's image is its own thumbnail.
                    return handFrame(frame, owner, container, 'IWICBitmapSource', out);
                }
                guest.setPtr(out, 0);
                return WINCODEC.CODECNOTHUMBNAIL;
            },
        }, state, {
            lastRelease: ()=>owner.refCount === 1 ? owner.lastRelease?.() : undefined,
            destroy: ()=>{
                frame.storage?.drop();
                owner.release();
            },
        });
        owner.addRef();
        frame.storage?.hold();
        return hand(result, name, destination);
    };

    /**
     * A decoder for bytes, by the container their first bytes name.
     *
     * @param {Uint8Array} bytes
     */
    const decoderFor = bytes=>{
        const container = sniff(bytes);
        if (!container || !container.decode)
        {
            if (container)
            {
                diverge(`IWICImagingFactory (${container.name})`, 'this container is not decoded');
            }
            throw new CodecError(WINCODEC.COMPONENTNOTFOUND, 'no decoder for these bytes');
        }
        const decoder = makeDecoder(container);
        /** @type {{ image: import('./frames.js').DecodedImage | null }} */ (decoder.state).image =
            decodeContainer(container, bytes, guest.run);
        return decoder;
    };

    // ---- colour contexts ---------------------------------------------------------

    const makeColorContext = ()=>{
        // The profile is the context's own, in the heap as WIC keeps it: `at`, `length`.
        const state = { type: 0, profile: /** @type {{ at: number, length: number } | null} */ (
            null), space: 0 };
        /** @param {number} at @param {number} length */
        const setProfile = (at, length)=>{
            if (state.profile)
            {
                host.heap.free(state.profile.at);
            }
            state.profile = { at, length };
            state.type = 1;
        };
        return make(CLSID.COLOR_CONTEXT, ['IWICColorContext'], {
            InitializeFromFilename: async(object, [name])=>{
                if (name === 0)
                {
                    return E_INVALIDARG;
                }
                const block = await readIntoHeap(host.files, { heap: host.heap, guest },
                    guest.wstr(name, 260 * 2));
                if (!block)
                {
                    return ERROR_FILE_NOT_FOUND;
                }
                if (block === NO_ROOM)
                {
                    return E_OUTOFMEMORY;
                }
                setProfile(block.at, block.size);
                return S_OK;
            },
            InitializeFromMemory: (object, [buffer, size])=>{
                if (buffer === 0)
                {
                    return E_INVALIDARG;
                }
                const at = keepBlock(guest, host.heap, buffer, size);
                if (at === 0)
                {
                    return E_OUTOFMEMORY;
                }
                setProfile(at, size);
                return S_OK;
            },
            InitializeFromExifColorSpace: (object, [space])=>{
                // A profile stays; an EXIF colour space may be named again.
                if (state.type === 1)
                {
                    return WINCODEC.WRONGSTATE;
                }
                state.type = 2;
                state.space = space;
                return S_OK;
            },
            GetType: (object, [out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                guest.set32(out, state.type);
                return S_OK;
            },
            GetProfileBytes: (object, [size, buffer, actual])=>{
                if (state.type !== 1 || !state.profile)
                {
                    return WINCODEC.NOTINITIALIZED;
                }
                if (actual === 0)
                {
                    return E_INVALIDARG;
                }
                guest.set32(actual, state.profile.length);
                if (buffer !== 0 && size >= state.profile.length)
                {
                    guest.copy(buffer, state.profile.at, state.profile.length);
                }
                return buffer !== 0 && size < state.profile.length
                    ? WINCODEC.INSUFFICIENTBUFFER : S_OK;
            },
            GetExifColorSpace: (object, [out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                guest.set32(out, state.type === 2 ? state.space : 0xffffffff);
                return S_OK;
            },
        }, state, { destroy: ()=>{
            if (state.profile)
            {
                host.heap.free(state.profile.at);
                state.profile = null;
            }
        } });
    };

    // ---- the factory -------------------------------------------------------------

    /**
     * Something this build does not make: refused, said once.
     *
     * @param {string} what @returns {import('./kit.js').Method}
     */
    const refuse = what=>(object, args)=>{
        const out = args[args.length - 1];
        if (out !== 0 && out !== undefined)
        {
            guest.setPtr(out, 0);
        }
        diverge(`IWICImagingFactory::${what}`, 'not provided');
        return WINCODEC.COMPONENTNOTFOUND;
    };

    /** @param {() => ComObject} maker @param {string} name */
    const creator = (maker, name)=>(/** @type {ComObject} */ object, /** @type {number[]} */ [out])=>
        (out === 0 ? E_INVALIDARG : hand(maker(), name, out));

    /** @type {Record<string, import('./kit.js').Method>} */
    const factoryMethods = {
        CreateDecoderFromFilename: async(object, [name, vendor, mode, options, out])=>{
            void vendor;
            void mode;
            void options;
            if (name === 0 || out === 0)
            {
                return E_INVALIDARG;
            }
            guest.setPtr(out, 0);
            // Decoded where the file was read into the process; the decoder keeps nothing of it.
            const decoder = await withFile(host.files, { heap: host.heap, guest },
                guest.wstr(name, 260 * 2), decoderFor);
            return decoder === null ? ERROR_FILE_NOT_FOUND : decoder === NO_ROOM ? E_OUTOFMEMORY
                : hand(decoder, 'IWICBitmapDecoder', out);
        },
        CreateDecoderFromStream: async(object, [stream, vendor, options, out])=>{
            void vendor;
            void options;
            if (stream === 0 || out === 0)
            {
                return E_INVALIDARG;
            }
            guest.setPtr(out, 0);
            const caller = thread();
            const decoder = await withStreamBytes(stream, caller, decoderFor);
            try
            {
                await hold(decoder.state.held, stream, caller);
            }
            catch (e){
                decoder.release();
                throw e;
            }
            return hand(decoder, 'IWICBitmapDecoder', out);
        },
        CreateDecoderFromFileHandle: async(object, [handle, vendor, options, out])=>{
            void vendor;
            void options;
            if (out === 0)
            {
                return E_INVALIDARG;
            }
            guest.setPtr(out, 0);
            if (!host.fileOf)
            {
                diverge('IWICImagingFactory::CreateDecoderFromFileHandle', 'not provided');
                return E_NOTIMPL;
            }
            const file = host.fileOf(lowDword(handle));
            const entry = file ? host.files.stat(file.path) : null;
            const decoder = file && entry ? await withBytes(host.files, { heap: host.heap, guest },
                file.node, 0, entry.size, decoderFor) : null;
            return decoder === null ? E_INVALIDARG : decoder === NO_ROOM ? E_OUTOFMEMORY
                : hand(decoder, 'IWICBitmapDecoder', out);
        },
        CreateComponentInfo: (object, [clsid, out])=>{
            if (clsid === 0 || out === 0)
            {
                return E_INVALIDARG;
            }
            const info = infos.make(guest.guid(clsid));
            if (!info)
            {
                guest.setPtr(out, 0);
                return WINCODEC.COMPONENTNOTFOUND;
            }
            return hand(info, 'IWICComponentInfo', out);
        },
        CreateDecoder: (object, [format, vendor, out])=>{
            void vendor;
            if (format === 0 || out === 0)
            {
                return E_INVALIDARG;
            }
            const wanted = guest.guid(format);
            const container = CONTAINERS.find(c=>c.guid === wanted && c.decode);
            if (!container)
            {
                guest.setPtr(out, 0);
                return WINCODEC.COMPONENTNOTFOUND;
            }
            return hand(makeDecoder(container), 'IWICBitmapDecoder', out);
        },
        CreateEncoder: (object, [format, vendor, out])=>{
            void vendor;
            if (format === 0 || out === 0)
            {
                return E_INVALIDARG;
            }
            guest.setPtr(out, 0);
            const container = CONTAINERS.find(c=>c.guid === guest.guid(format));
            const encoder = container ? makeEncoder(container) : null;
            if (!encoder)
            {
                diverge('IWICImagingFactory::CreateEncoder',
                    `no encoder is provided (${container?.name ?? 'unknown container'})`);
                return WINCODEC.COMPONENTNOTFOUND;
            }
            return hand(encoder, 'IWICBitmapEncoder', out);
        },
        CreatePalette: creator(()=>makePalette(), 'IWICPalette'),
        CreateFormatConverter: creator(makeConverter, 'IWICFormatConverter'),
        CreateBitmapScaler: creator(makeScaler, 'IWICBitmapScaler'),
        CreateBitmapClipper: creator(makeClipper, 'IWICBitmapClipper'),
        CreateBitmapFlipRotator: creator(makeFlipRotator, 'IWICBitmapFlipRotator'),
        CreateStream: creator(makeStream, 'IWICStream'),
        CreateColorContext: creator(makeColorContext, 'IWICColorContext'),
        CreateColorTransformer: refuse('CreateColorTransformer'),
        CreateBitmap: (object, [width, height, format, option, out])=>{
            void option;
            if (format === 0 || out === 0 || width === 0 || height === 0)
            {
                return E_INVALIDARG;
            }
            const f = formatOf(guest.guid(format));
            if (!f)
            {
                guest.setPtr(out, 0);
                return WINCODEC.UNSUPPORTEDPIXELFORMAT;
            }
            return hand(makeBitmap(width, height, f), 'IWICBitmap', out);
        },
        CreateBitmapFromSource: async(object, [source, option, out])=>{
            void option;
            if (source === 0 || out === 0)
            {
                return E_INVALIDARG;
            }
            return hand(await bitmapFrom(sourceAt(source), null, thread()), 'IWICBitmap', out);
        },
        CreateBitmapFromSourceRect: async(object, [source, x, y, width, height, out])=>{
            if (source === 0 || out === 0)
            {
                return E_INVALIDARG;
            }
            const caller = thread();
            const from = sourceAt(source);
            const d = await from.describe(caller);
            // Windows clips the rectangle to the source rather than refusing it.
            const left = Math.min(x >>> 0, d.width);
            const top = Math.min(y >>> 0, d.height);
            const r = { x: left, y: top, width: Math.min(width >>> 0, d.width - left),
                height: Math.min(height >>> 0, d.height - top) };
            if (r.width === 0 || r.height === 0)
            {
                return E_INVALIDARG;
            }
            return hand(await bitmapFrom(from, r, caller), 'IWICBitmap', out);
        },
        CreateBitmapFromMemory: (object, [width, height, format, stride, size, buffer, out])=>{
            if (format === 0 || buffer === 0 || out === 0)
            {
                return E_INVALIDARG;
            }
            const f = formatOf(guest.guid(format));
            if (!f)
            {
                return WINCODEC.UNSUPPORTEDPIXELFORMAT;
            }
            const row = rowBytes(f, width);
            if (stride < row)
            {
                return E_INVALIDARG;
            }
            if (size < stride * height)
            {
                return WINCODEC.INSUFFICIENTBUFFER;
            }
            const bitmap = makeBitmap(width, height, f);
            const state = /** @type {{ address: number, stride: number }} */ (bitmap.state);
            try
            {
                for (let y = 0; y < height; y++)
                {
                    guest.copy(state.address + y * state.stride, wholeAddress(buffer) + y * stride,
                        row);
                }
            }
            catch (e){
                bitmap.release();
                throw e;
            }
            return hand(bitmap, 'IWICBitmap', out);
        },
        CreateBitmapFromHBITMAP: (object, [bitmap, palette, options, out])=>{
            void palette;
            if (out === 0 || bitmap === 0)
            {
                return E_INVALIDARG;
            }
            const pixels = host.bitmapOf?.(bitmap) ?? null;
            if (!pixels)
            {
                if (!host.bitmapOf)
                {
                    diverge('IWICImagingFactory::CreateBitmapFromHBITMAP', 'not provided');
                }
                return E_INVALIDARG;
            }
            // WICBitmapUseAlpha 0, UsePremultipliedAlpha 1, IgnoreAlpha 2.
            const name = options === 2 || !pixels.alpha ? '32bppBGR'
                : options === 1 ? '32bppPBGRA' : '32bppBGRA';
            return hand(bitmapOfBgra(pixels, name), 'IWICBitmap', out);
        },
        CreateBitmapFromHICON: (object, [icon, out])=>{
            if (out === 0 || icon === 0)
            {
                return E_INVALIDARG;
            }
            const pixels = host.iconOf?.(icon) ?? null;
            if (!pixels)
            {
                if (!host.iconOf)
                {
                    diverge('IWICImagingFactory::CreateBitmapFromHICON', 'not provided');
                }
                return E_INVALIDARG;
            }
            return hand(bitmapOfBgra(pixels, '32bppBGRA'), 'IWICBitmap', out);
        },
        CreateComponentEnumerator: (object, [types, options, out])=>{
            void options;
            if (out === 0)
            {
                return E_INVALIDARG;
            }
            return infos.enumerate(types >>> 0, out);
        },
        CreateFastMetadataEncoderFromDecoder: refuse('CreateFastMetadataEncoderFromDecoder'),
        CreateFastMetadataEncoderFromFrameDecode:
            refuse('CreateFastMetadataEncoderFromFrameDecode'),
        CreateQueryWriter: refuse('CreateQueryWriter'),
        CreateQueryWriterFromReader: refuse('CreateQueryWriterFromReader'),
        CreateImageEncoder: refuse('CreateImageEncoder'),
        CreateMetadataReader: refuse('CreateMetadataReader'),
        CreateMetadataReaderFromContainer: refuse('CreateMetadataReaderFromContainer'),
        CreateMetadataWriter: refuse('CreateMetadataWriter'),
        CreateMetadataWriterFromReader: refuse('CreateMetadataWriterFromReader'),
        CreateQueryReaderFromBlockReader: refuse('CreateQueryReaderFromBlockReader'),
        CreateQueryWriterFromBlockWriter: refuse('CreateQueryWriterFromBlockWriter'),
        CreateEncoderPropertyBag: (object, [bags, count, out])=>(out === 0 || !bags && count > 0
            ? E_INVALIDARG : hand(optionsOf(bags, count), 'IPropertyBag2', out)),
    };

    /**
     * A bitmap of top-down BGRA texels in a 32-bit format.
     *
     * @param {import('./kit.js').HeldPixels} pixels @param {string} name
     */
    const bitmapOfBgra = (pixels, name)=>{
        const f = /** @type {import('./formats.js').PixelFormat} */ (formatOf(
            /** @type {Record<string, string>} */ (GUID)[`PixelFormat${name}`]));
        let bitmap;
        try
        {
            bitmap = makeBitmap(pixels.width, pixels.height, f,
                pixels.transfer ? { pixels } : undefined);
            const address = /** @type {{ address: number }} */ (bitmap.state).address;
            const length = pixels.width * pixels.height * 4;
            if (name === '32bppPBGRA')
            {
                if (address !== pixels.at)
                {
                    guest.copy(address, pixels.at, length);
                }
                editRecords(guest, address, length,
                    bgra=>rowsOf(guest.run).premultiply(bgra), 4);
            }
            else if (!pixels.transfer)
            {
                guest.copy(address, pixels.at, length);
            }
            return bitmap;
        }
        catch (e){
            bitmap?.release();
            throw e;
        }
        finally
        {
            if (!pixels.transfer || !bitmap)
            {
                pixels.free();
            }
        }
    };

    const makeFactory = ()=>make(GUID.CLSID_ImagingFactory,
        ['IWICImagingFactory', 'IWICImagingFactory2', 'IWICComponentFactory'], factoryMethods, {});

    const infos = createInfos(kit, host, {
        decoder: container=>makeDecoder(container),
        encoder: container=>makeEncoder(container),
        converter: makeConverter,
    });

    /**
     * WICConvertBitmapSource: the source itself (another reference) when it
     * is in the format already, else a converter over it.
     *
     * @param {number} format @param {number} source @param {number} out
     * @returns {Promise<number>}
     */
    const convertBitmapSource = async(format, source, out)=>{
        if (format === 0 || source === 0 || out === 0)
        {
            return E_INVALIDARG;
        }
        guest.setPtr(out, 0);
        const caller = thread();
        const target = guest.guid(format);
        try
        {
            const d = await sourceAt(source).describe(caller);
            if (d.format === target)
            {
                const object = ours(source);
                if (object)
                {
                    object.addRef();
                }
                else
                {
                    await method(caller, source, 1, []);
                }
                guest.setPtr(out, source);
                return S_OK;
            }
        }
        catch (e){
            if (e instanceof CodecError)
            {
                return e.hr;
            }
            throw e;
        }
        const converter = makeConverter();
        const initialize = converter.interfaceFor(INTERFACES.IWICFormatConverter.iid)
            ?.methods.find(m=>m.name === 'Initialize');
        const hr = await /** @type {any} */ (initialize).invoke(converter,
            [source, format, 0, 0, 0, 0, PALETTE_TYPE.MEDIAN_CUT]);
        if (hr < 0)
        {
            await letGo(heldOf(converter), caller);
            converter.release();
            return hr;
        }
        return hand(converter, 'IWICBitmapSource', out);
    };

    /**
     * WICCreateBitmapFromSection(Ex): a bitmap over a view of a section.
     *
     * @param {number[]} args  width, height, format, section, stride, offset, [access,] out
     */
    const bitmapFromSection = args=>{
        const width = args[0] >>> 0;
        const height = args[1] >>> 0;
        const format = wholeAddress(args[2]);
        const section = args[3] >>> 0;
        const stride = args[4] >>> 0;
        const offset = args[5] >>> 0;
        const out = wholeAddress(args[args.length - 1]);
        if (format === 0 || out === 0 || section === 0)
        {
            return E_INVALIDARG;
        }
        const f = formatOf(guest.guid(format));
        if (!f)
        {
            return WINCODEC.UNSUPPORTEDPIXELFORMAT;
        }
        if (stride < rowBytes(f, width))
        {
            return E_INVALIDARG;
        }
        if (!host.mapSection)
        {
            diverge('WICCreateBitmapFromSection', 'not provided');
            return E_INVALIDARG;
        }
        /** @param {number} at */
        const publish = at=>{
            const address = wholeAddress(at);
            if (!address)
            {
                return E_INVALIDARG;
            }
            let bitmap;
            try
            {
                bitmap = makeBitmap(width, height, f, { address, stride });
            }
            catch (e){
                releaseSection(address);
                throw e;
            }
            return hand(bitmap, 'IWICBitmap', out);
        };
        const mapped = host.mapSection(section, offset, stride * height);
        return typeof mapped === 'number' ? publish(mapped) : mapped.then(publish);
    };

    return {
        kit, makeFactory, makeConverter, makePalette, convertBitmapSource, bitmapFromSection,
        makeColorContext,
        /** Each class a program can make by CLSID, with the factory of its objects. */
        classes: /** @type {[string, () => ComObject][]} */ ([
            [GUID.CLSID_ImagingFactory, makeFactory],
            [CLSID_IMAGING_FACTORY2, makeFactory],
            [GUID.CLSID_DefaultFormatConverter, makeConverter],
            ...CONTAINERS.filter(c=>c.decode).map(c=>/** @type {[string, () => ComObject]} */ (
                [c.decoder, ()=>makeDecoder(c)])),
            ...CONTAINERS.filter(c=>writes(c.name)).map(c=>
                /** @type {[string, () => ComObject]} */ (
                    [c.encoder, ()=>/** @type {ComObject} */ (makeEncoder(c))])),
        ]),
    };
}
