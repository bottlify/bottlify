/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * WIC's encoders: an encoder of a container, its frame and the options a program sets for it.
 *
 * A frame's pixels gather in a block of the process's heap, in the format the file will have, and
 * the whole file (`encode.js`) is written to the program's stream as the frame is committed: what
 * Windows writes as lines come, which a program sees only in the stream.
 */

import { VARIANT } from '../common/variant.js';
import { wholeAddress } from '../common/pointers.js';
import { guestFields } from '../../../system/port.js';
import { bmpEncoding, encodeInto } from './encode.js';
import { pngEncoding } from './png.js';
import { GIF_END, gifPart } from './gif.js';
import { jpegEncoding } from './jpeg.js';
import { formatOf, rowBytes } from './formats.js';
import { CodecError, WINCODEC } from './frames.js';
import { E_FAIL, E_INVALIDARG, E_OUTOFMEMORY, S_OK } from './kit.js';
import { GUID, INTERFACES } from './layout.js';
import { checkedRect, convertedSource, withBlock } from './sources.js';
import { COMPRESSION, tiffPart } from './tiff.js';

/** @typedef {import('./encode.js').Encodable} Encodable */
/** @typedef {import('../images-rust/commands.js').Run} Run */
/** @typedef {import('./formats.js').PixelFormat} PixelFormat */
/** @typedef {import('../ole32/objects.js').ComObject} ComObject */

const CLSID_FRAME = '{B7A73A04-9D07-4E54-8C4C-C3B8E1A6E90A}';
const CLSID_OPTIONS = '{B7A73A04-9D07-4E54-8C4C-C3B8E1A6E90B}';
const STG_E_MEDIUMFULL = 0x80030070 | 0;
const STREAM_SEEK_SET = 0;

const [VT_EMPTY, VT_I4, VT_R4, VT_BOOL, VT_UI1, VT_ARRAY] = [0, 3, 4, 11, 17, 0x2000];
const PROPBAG2_TYPE_DATA = 1;

/** WICJpegYCrCbSubsamplingOption's: unsaid, 4:2:0, 4:2:2, 4:4:4 and 4:4:0. */
const SAMPLINGS = /** @type {const} */ ([undefined, [2, 2], [2, 1], [1, 1], [1, 2]]);
/** The options kept and not done, but where they are as nobody set them. */
const NOT_DONE = ['InterlaceOption', 'FilterOption', 'EnableV5Header32bppBGRA', 'BitmapTransform',
    'SuppressApp0'];

/** WICTiffCompressionOption's: none, and the two that are LZW here; the others are LZW too. */
const TIFF_NONE = 1;
const TIFF_LZW = [0, 4, 7];

/** Where PNG's bytes of a 16-bit channel lie: the high one first. */
const WORDS = Object.freeze([1, 0, 3, 2, 5, 4, 7, 6]);
/** And where TIFF's do, for a file of low bytes first. */
const AS_THEY_ARE = Object.freeze([0, 1, 2, 3, 4, 5, 6, 7]);
const GREY = Object.freeze({ grey: true });
/** A BMP of a palette has the whole of one, whatever its depth. */
const TABLE = Object.freeze({ colours: 256 });

/** @typedef {Map<string, number | null>} Options */
/** What is written of a file: its bytes, its frames, where in it a TIFF's last image says the next
 * is, and a GIF's own colours.
 * @typedef {{ stream: number, committed: number, done: boolean, at: number, link: number,
 *     palette: number[] | null }} FileSoFar */
/** @typedef {(image: Encodable, run: Run | undefined, options: Options, file: FileSoFar) =>
 *     import('./encode.js').Encoding & { link?: number }} Writing */
/** @typedef {{ file: Writing, several?: boolean, end?: Uint8Array,
 *     formats: Readonly<Record<string, Partial<Encodable>>>,
 *     options: readonly [name: string, type: number, initial: number | null][] }} Kind */

/**
 * What each container is written from: its formats, each with what `encode.js` is told of it, and
 * the options of its frames, each with its type and what it is where nobody set it. One of
 * `several` has as many frames as a program makes, each a part of the file written as it is
 * committed. @type {Readonly<Record<string, Kind>>}
 */
const WRITTEN = Object.freeze({
    Png: {
        file: pngEncoding,
        formats: { BlackWhite: GREY, '2bppGray': GREY, '4bppGray': GREY, '8bppGray': GREY,
            '16bppGray': { grey: true, order: WORDS.slice(0, 2) },
            '1bppIndexed': {}, '2bppIndexed': {}, '4bppIndexed': {}, '8bppIndexed': {},
            '24bppBGR': {}, '32bppBGRA': { alpha: true }, '48bppRGB': { order: WORDS.slice(0, 6) },
            '64bppRGBA': { alpha: true, order: WORDS } },
        options: [['InterlaceOption', VT_BOOL, 0], ['FilterOption', VT_UI1, 0]],
    },
    Bmp: {
        file: bmpEncoding,
        formats: { '1bppIndexed': TABLE, '4bppIndexed': TABLE, '8bppIndexed': TABLE,
            '16bppBGR555': {}, '16bppBGR565': { masks: [0xf800, 0x7e0, 0x1f] }, '24bppBGR': {},
            '32bppBGR': {} },
        options: [['EnableV5Header32bppBGRA', VT_BOOL, 0]],
    },
    Jpeg: {
        file: (image, run, options)=>jpegEncoding(image, run, {
            quality: options.get('ImageQuality') ?? undefined,
            sampling: SAMPLINGS[options.get('JpegYCrCbSubsampling') ?? 0] }),
        formats: { '8bppGray': GREY, '24bppBGR': {} },
        options: [['ImageQuality', VT_R4, null], ['BitmapTransform', VT_UI1, 0],
            ['Luminance', VT_I4 | VT_ARRAY, null], ['Chrominance', VT_I4 | VT_ARRAY, null],
            ['JpegYCrCbSubsampling', VT_UI1, 0], ['SuppressApp0', VT_BOOL, 0]],
    },
    Gif: {
        file: (image, run, options, { committed, palette })=>
            gifPart(image, run, { first: committed === 0, palette }),
        several: true,
        end: GIF_END,
        formats: { '8bppIndexed': {} },
        options: [],
    },
    Tiff: {
        file: (image, run, options, { at })=>tiffPart(image, run, { at, compression:
            options.get('TiffCompressionMethod') === TIFF_NONE ? COMPRESSION.none : undefined }),
        several: true,
        formats: { BlackWhite: GREY, '4bppGray': GREY, '8bppGray': GREY,
            '16bppGray': { grey: true, order: AS_THEY_ARE.slice(0, 2) },
            '1bppIndexed': {}, '4bppIndexed': {}, '8bppIndexed': {}, '24bppBGR': {},
            '32bppBGRA': { alpha: true }, '32bppPBGRA': { alpha: true, associated: true },
            '48bppRGB': { order: AS_THEY_ARE.slice(0, 6) },
            '64bppRGBA': { alpha: true, order: AS_THEY_ARE },
            '64bppPRGBA': { alpha: true, associated: true, order: AS_THEY_ARE },
            '32bppCMYK': { inks: true, order: AS_THEY_ARE.slice(0, 4) } },
        options: [['TiffCompressionMethod', VT_UI1, 0], ['CompressionQuality', VT_R4, null]],
    },
});

/** Whether a container is written here. @param {string} container */
export const writes = container=>container in WRITTEN;

/** The GUIDs of the formats a container is written in. @param {string} container */
export const writtenFormats = container=>Object.keys(WRITTEN[container]?.formats ?? {})
    .map(name=>named(name).guid);

/** @param {string} name */
const named = name=>/** @type {PixelFormat} */ (formatOf(
    /** @type {Record<string, string>} */ (GUID)[`PixelFormat${name}`]));

/**
 * The format a container is written in for one asked of it: that one, or the nearest that loses
 * least - a palette with room for it, its alpha where the file has any, and its depth.
 *
 * @param {string} container @param {PixelFormat} asked
 */
export function writtenAs(container, asked){
    const { formats } = WRITTEN[container];
    const grey = asked.channels === 1 && !asked.indexed && '8bppGray' in formats;
    const nearest = asked.bpp <= 8 ? ['1bppIndexed', '2bppIndexed', '4bppIndexed', '8bppIndexed']
        .filter(name=>named(name).bpp >= asked.bpp)
        : asked.bpp === 32 && !asked.alpha && asked.channels === 3 ? ['32bppBGR', '24bppBGR']
            : [...asked.bpp > 32 ? [asked.alpha ? '64bppRGBA' : '48bppRGB'] : [],
                ...asked.alpha ? ['32bppBGRA', '32bppBGR'] : [], '24bppBGR'];
    const name = [asked.name, ...grey ? ['8bppGray'] : [], ...nearest, '24bppBGR']
        .find(each=>each in formats);
    return named(/** @type {string} */ (name));
}

/** A palette's greys, black first, where a picture of one channel is written by a palette.
 * @param {number} bpp */
const greys = bpp=>Array.from({ length: 1 << bpp }, (_, i)=>{
    const value = Math.round(i * 255 / ((1 << bpp) - 1));
    return (0xff000000 | value * 0x10101) >>> 0;
});

/** @typedef {{ object: ComObject | null, pointer: number }[]} Held */
/** @typedef {import('./sources.js').Source} Source */
/** @typedef {{ kit: ReturnType<typeof import('./kit.js').createKit>,
 *     host: import('./kit.js').CodecsHost, access: import('./sources.js').GuestAccess,
 *     ours: (pointer: number) => ComObject | null, thread: () => unknown }} Common */
/** @typedef {{ hold: (held: Held, pointer: number, caller: unknown) => Promise<void>,
 *     holding: (held: Held) => { destroy: () => void, lastRelease: () => Promise<void> },
 *     sourceAt: (pointer: number) => Source, infoOf: (clsid: string) => ComObject | null,
 *     paletteOf: (pointer: number, caller: unknown) => Promise<{ colours: number[] }>,
 *     copyPixels: (source: Source, caller: unknown, rect: import('./sources.js').Rect,
 *         format: PixelFormat, buffer: number, stride: number, fresh?: boolean) => Promise<void>
 *     }} Shared */
/** What `objects.js` has for every object of WIC's. @typedef {Common & Shared} EncoderTools */

/** @param {EncoderTools} tools */
export function createEncoders(tools){
    const { kit, host, access, ours, thread, hold, holding, sourceAt, copyPixels, paletteOf,
        infoOf } = tools;
    const { guest } = host;
    const { make, hand, doubleOf, rect, method, diverge } = kit;
    const POINTER = guest.pointerSize;
    /** PROPBAG2: dwType, vt, cfType, dwHint, pstrName and clsid. */
    const BAG = POINTER === 8 ? { NAME: 16, SIZE: 40 } : { NAME: 12, SIZE: 32 };
    const VARIANT_BYTES = VARIANT.sizeOf(POINTER);

    /**
     * IPropertyBag2 over named options: what a program reads, sets and a frame is made with.
     *
     * @param {readonly [name: string, type: number, initial: number | null][]} options
     */
    const makeOptions = options=>{
        const values = new Map(options.map(([name, , initial])=>[name, initial]));
        /** @param {number} bag */
        const askedAt = bag=>{
            const name = guest.ptr(bag + BAG.NAME);
            const text = name === 0 ? '' : guest.wstr(name, 256 * 2);
            return options.find(([own])=>own === text) ?? null;
        };
        return make(CLSID_OPTIONS, ['IPropertyBag2'], {
            Read: (object, [count, bags, log, out, errors])=>{
                void log;
                for (let i = 0; i < count; i++)
                {
                    const option = askedAt(bags + i * BAG.SIZE);
                    if (!option)
                    {
                        // Its own error word and those after it stay as they were.
                        return E_FAIL;
                    }
                    errors !== 0 && guest.set32(errors + i * 4, S_OK);
                    const [name, type] = option;
                    const value = values.get(name) ?? null;
                    const at = out + i * VARIANT_BYTES;
                    guest.fill(at, 0, VARIANT_BYTES);
                    guest.set16(at, value === null ? VT_EMPTY : type);
                    type === VT_R4 ? guest.setF32(at + 8, value ?? 0)
                        : guest.set32(at + 8, value ?? 0);
                }
                return S_OK;
            },
            Write: (object, [count, bags, given])=>{
                for (let i = 0; i < count; i++)
                {
                    const option = askedAt(bags + i * BAG.SIZE);
                    if (!option)
                    {
                        return E_FAIL;
                    }
                    const [name, type] = option;
                    const at = given + i * VARIANT_BYTES;
                    if (guest.u16(at) !== type)
                    {
                        return WINCODEC.PROPERTYUNEXPECTEDTYPE;
                    }
                    if (type & VT_ARRAY)
                    {
                        diverge(`IPropertyBag2::Write (${name})`, 'a table of the program\'s '
                            + 'own is not used');
                        continue;
                    }
                    values.set(name, type === VT_UI1 ? guest.u8(at + 8)
                        : type === VT_BOOL ? guest.u16(at + 8)
                            : type === VT_R4 ? guest.f32(at + 8) : guest.u32(at + 8));
                }
                return S_OK;
            },
            CountProperties: (object, [out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                guest.set32(out, options.length);
                return S_OK;
            },
            GetPropertyInfo: (object, [first, count, bags, out])=>{
                if (first + count > options.length)
                {
                    return WINCODEC.VALUEOUTOFRANGE;
                }
                options.slice(first, first + count).forEach(([name, type], i)=>{
                    const at = bags + i * BAG.SIZE;
                    // The name is the caller's to free (CoTaskMemFree).
                    const text = host.heap.allocate((name.length + 1) * 2);
                    text !== 0 && guest.writeWide(wholeAddress(text), name);
                    guest.fill(at, 0, BAG.SIZE);
                    guest.set32(at, PROPBAG2_TYPE_DATA);
                    guest.set16(at + 4, type);
                    guest.setPtr(at + BAG.NAME, text);
                });
                out !== 0 && guest.set32(out, count);
                return S_OK;
            },
        }, { values });
    };

    /** A stream's method, ours or the program's. @param {number} stream @param {string} name
     * @param {number} slot @param {number[]} args @param {unknown} caller */
    const ofStream = async(stream, name, slot, args, caller)=>{
        const object = ours(stream);
        const own = object?.interfaceFor(INTERFACES.IStream.iid)?.methods
            .find(each=>each.name === name);
        return (object && own?.invoke ? await own.invoke(object, args)
            : await method(caller, stream, slot, args)) | 0;
    };

    /**
     * A part of a file written where its stream stands, the end of what there is.
     *
     * @param {FileSoFar} over @param {import('./encode.js').Encoding} part @param {unknown} caller
     */
    const writeTo = (over, part, caller)=>withBlock(access, part.size + 4, async block=>{
        const size = encodeInto(guest, block + 4, part);
        const hr = await ofStream(over.stream, 'Write', 4, [block + 4, size, block], caller);
        if (hr >= 0 && guest.u32(block) !== size)
        {
            return STG_E_MEDIUMFULL;
        }
        over.at += hr >= 0 ? size : 0;
        return hr;
    });

    /** A number written into a file before its end, and the stream back at that.
     * @param {FileSoFar} over @param {number} at @param {number} value @param {unknown} caller */
    const writeBack = (over, at, value, caller)=>withBlock(access, 8, async block=>{
        guest.set32(block + 4, value);
        let hr = await ofStream(over.stream, 'Seek', 5, [at, 0, STREAM_SEEK_SET, 0], caller);
        hr = hr < 0 ? hr : await ofStream(over.stream, 'Write', 4, [block + 4, 4, block], caller);
        return hr < 0 ? hr : ofStream(over.stream, 'Seek', 5, [over.at, 0, STREAM_SEEK_SET, 0],
            caller);
    });

    /**
     * A frame of an encoder's.
     *
     * @param {import('./frames.js').Container} container @param {ComObject} encoder
     * @param {FileSoFar} over
     */
    const makeFrame = (container, encoder, over)=>{
        const kind = WRITTEN[container.name];
        const state = { ready: false, committed: false, width: 0, height: 0, block: 0, stride: 0,
            lines: 0, format: /** @type {PixelFormat | null} */ (null),
            palette: /** @type {number[] | null} */ (null),
            options: /** @type {Options} */ (new Map()),
            dpi: /** @type {[number, number]} */ ([0, 0]) };
        const free = ()=>{
            const at = state.block;
            state.block = 0;
            at !== 0 && host.heap.free(at);
        };
        encoder.addRef();
        const hooks = holding([{ object: encoder, pointer: 0 }]);
        const wrong = ()=>(!state.ready || state.committed ? WINCODEC.WRONGSTATE : S_OK);
        /** The lines' place in the frame's block, made with the first of them.
         * @param {number} count @returns {number} where they go, or a CodecError */
        const roomFor = count=>{
            const { format, width, height } = state;
            if (!format || width === 0 || height === 0)
            {
                throw new CodecError(WINCODEC.WRONGSTATE, 'a frame of no size or format');
            }
            if (state.lines + count > height)
            {
                throw new CodecError(WINCODEC.CODECTOOMANYSCANLINES, 'past the frame');
            }
            if (state.block === 0)
            {
                state.stride = rowBytes(format, width);
                state.block = wholeAddress(host.heap.allocate(state.stride * height));
                if (state.block === 0)
                {
                    throw new CodecError(E_OUTOFMEMORY, 'no memory for a frame');
                }
            }
            return state.block + state.lines * state.stride;
        };
        return make(CLSID_FRAME, ['IWICBitmapFrameEncode'], {
            Initialize: (object, [options])=>{
                if (state.ready)
                {
                    return WINCODEC.WRONGSTATE;
                }
                const given = options === 0 ? null : ours(options)?.state?.values ?? null;
                if (options !== 0 && !given)
                {
                    diverge('IWICBitmapFrameEncode::Initialize', 'options of the program\'s own '
                        + 'are not read');
                }
                for (const name of NOT_DONE.filter(each=>given?.get(each)))
                {
                    diverge(`${container.name} encoder`, `the option ${name} is not done`);
                }
                const asked = given?.get('TiffCompressionMethod') ?? 0;
                if (asked !== TIFF_NONE && !TIFF_LZW.includes(asked))
                {
                    diverge('Tiff encoder', `compression ${asked} is LZW here`);
                }
                state.options = given ?? state.options;
                state.ready = true;
                return S_OK;
            },
            SetSize: (object, [width, height])=>{
                if (wrong() !== S_OK || state.block !== 0)
                {
                    return WINCODEC.WRONGSTATE;
                }
                [state.width, state.height] = [width, height];
                return S_OK;
            },
            SetResolution: (object, [xl, xh, yl, yh])=>{
                state.dpi = [doubleOf(xl, xh), doubleOf(yl, yh)];
                return wrong();
            },
            SetPixelFormat: (object, [at])=>{
                if (at === 0)
                {
                    return E_INVALIDARG;
                }
                if (wrong() !== S_OK || state.block !== 0)
                {
                    return WINCODEC.WRONGSTATE;
                }
                const asked = formatOf(guest.guid(at));
                state.format = asked ? writtenAs(container.name, asked) : named('24bppBGR');
                guest.setGuid(at, state.format.guid);
                return S_OK;
            },
            SetPalette: async(object, [palette])=>{
                if (palette === 0)
                {
                    return E_INVALIDARG;
                }
                const { colours } = await paletteOf(palette, thread());
                if (!state.ready || colours.length === 0)
                {
                    return WINCODEC.NOTINITIALIZED;
                }
                state.palette = colours;
                return S_OK;
            },
            SetColorContexts: wrong,
            SetThumbnail: ()=>WINCODEC.UNSUPPORTEDOPERATION,
            WritePixels: (object, [count, stride, size, pixels])=>{
                if (wrong() !== S_OK || !state.format)
                {
                    return WINCODEC.WRONGSTATE;
                }
                const row = rowBytes(state.format, state.width);
                if (count === 0 || pixels === 0 || stride < row
                    || size < stride * (count - 1) + row)
                {
                    return E_INVALIDARG;
                }
                const at = roomFor(count);
                for (let y = 0; y < count; y++)
                {
                    guest.copy(at + y * state.stride, wholeAddress(pixels) + y * stride, row);
                }
                state.lines += count;
                return S_OK;
            },
            WriteSource: async(object, [pointer, area])=>{
                if (wrong() !== S_OK)
                {
                    return WINCODEC.WRONGSTATE;
                }
                const caller = thread();
                const source = sourceAt(pointer);
                const said = await source.describe(caller);
                const asked = rect(area);
                if (asked && (asked.width <= 0 || asked.height <= 0))
                {
                    return E_INVALIDARG;
                }
                const r = checkedRect(said, asked);
                const from = formatOf(said.format);
                if (!from)
                {
                    return WINCODEC.UNSUPPORTEDPIXELFORMAT;
                }
                if (state.width === 0 || state.height === 0)
                {
                    [state.width, state.height] = [r.width, r.height];
                }
                state.format ??= writtenAs(container.name, from);
                if (r.width !== state.width)
                {
                    return WINCODEC.SOURCERECTDOESNOTMATCHDIMENSIONS;
                }
                const to = state.format;
                if (to.indexed)
                {
                    state.palette ??= await source.palette(caller)
                        ?? (from.channels === 1 ? greys(from.bpp) : null);
                    if (!state.palette)
                    {
                        return WINCODEC.PALETTEUNAVAILABLE;
                    }
                }
                const at = roomFor(r.height);
                // No colour past those a pixel's bits can say.
                const colours = state.palette?.slice(0, 2 ** to.bpp) ?? null;
                await copyPixels(from === to ? source : convertedSource(source, to, colours),
                    caller, r, to, at, state.stride, true);
                state.lines += r.height;
                return S_OK;
            },
            Commit: async()=>{
                const { format, width, height, stride } = state;
                if (wrong() !== S_OK || !format || state.block === 0)
                {
                    return WINCODEC.WRONGSTATE;
                }
                if (state.lines !== height)
                {
                    return WINCODEC.UNEXPECTEDSIZE;
                }
                const file = kind.file({ width, height, bpp: format.bpp, alpha: false,
                    palette: state.palette ?? [], dpi: state.dpi, ...kind.formats[format.name],
                    rows: y=>guestFields(guest, state.block + y * stride, stride) },
                guest.run, state.options, over);
                const caller = thread();
                const start = over.at;
                let hr = await writeTo(over, file, caller);
                if (hr >= 0 && file.link !== undefined)
                {
                    hr = over.link === 0 ? hr : await writeBack(over, over.link, start, caller);
                    over.link = file.link;
                }
                if (hr >= 0)
                {
                    state.committed = true;
                    over.committed++;
                    free();
                }
                return hr;
            },
        }, state, { lastRelease: ()=>{
            free();
            return hooks.lastRelease();
        }, destroy: ()=>{
            free();
            hooks.destroy();
        } });
    };

    /** An encoder of a container, or null for one not written here.
     * @param {import('./frames.js').Container} container */
    const makeEncoder = container=>{
        const kind = WRITTEN[container.name];
        if (!kind)
        {
            return null;
        }
        /** @type {FileSoFar} */
        const over = { stream: 0, committed: 0, done: false, at: 0, link: 0, palette: null };
        /** @type {Held} */
        const held = [];
        /** @type {ComObject | null} */
        let info = null;
        const unready = ()=>(over.stream === 0 ? WINCODEC.NOTINITIALIZED
            : WINCODEC.UNSUPPORTEDOPERATION);
        /** @type {ComObject} */
        const encoder = make(container.encoder, ['IWICBitmapEncoder'], {
            Initialize: async(object, [stream])=>{
                if (stream === 0)
                {
                    return E_INVALIDARG;
                }
                if (over.stream !== 0)
                {
                    return WINCODEC.WRONGSTATE;
                }
                over.stream = stream;
                await hold(held, stream, thread());
                return S_OK;
            },
            GetContainerFormat: (object, [out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                guest.setGuid(out, container.guid);
                return S_OK;
            },
            GetEncoderInfo: (object, [out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                // One info an encoder, handed out again each time it is asked.
                info && !info.destroyed ? info.addRef() : info = infoOf(container.encoder);
                return info ? hand(info, 'IWICBitmapEncoderInfo', out)
                    : WINCODEC.COMPONENTNOTFOUND;
            },
            SetColorContexts: unready,
            SetPalette: async(object, [palette])=>{
                if (over.stream === 0 || container.name !== 'Gif')
                {
                    return unready();
                }
                if (palette === 0)
                {
                    return E_INVALIDARG;
                }
                over.palette = (await paletteOf(palette, thread())).colours;
                return S_OK;
            },
            SetThumbnail: unready,
            SetPreview: unready,
            CreateNewFrame: async(object, [out, optionsOut])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                if (over.stream === 0)
                {
                    return WINCODEC.NOTINITIALIZED;
                }
                if (over.done || over.committed > 0 && !kind.several)
                {
                    return WINCODEC.UNSUPPORTEDOPERATION;
                }
                const hr = await hand(makeFrame(container, encoder, over), 'IWICBitmapFrameEncode',
                    out);
                return hr < 0 || optionsOut === 0 ? hr
                    : hand(makeOptions(kind.options), 'IPropertyBag2', optionsOut);
            },
            Commit: async()=>{
                if (over.committed === 0 || over.done)
                {
                    return WINCODEC.WRONGSTATE;
                }
                over.done = true;
                const { end } = kind;
                return end ? writeTo(over, { size: end.length,
                    write: put=>put(end.length, out=>out.set(end)) }, thread()) : S_OK;
            },
        }, over, holding(held));
        return encoder;
    };

    /** A bag of the options a program names itself, nothing set (CreateEncoderPropertyBag).
     * @param {number} bags @param {number} count */
    const optionsOf = (bags, count)=>makeOptions(Array.from({ length: count }, (_, i)=>{
        const at = bags + i * BAG.SIZE;
        const name = guest.ptr(at + BAG.NAME);
        return [name === 0 ? '' : guest.wstr(name, 256 * 2), guest.u16(at + 4), null];
    }));

    return { makeEncoder, optionsOf };
}
