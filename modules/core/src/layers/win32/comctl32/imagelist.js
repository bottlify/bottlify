/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * comctl32's image lists.
 *
 * An image list is a strip of same-sized images addressed by index. The
 * indices are what a caller keeps: it adds a bitmap, keeps the index it was
 * given, and passes that index back to draw. A strip of eight added at once
 * is eight indices, which is why the added bitmap's width is divided by the
 * list's image width; that needs the bitmap's size, which is gdi32's and
 * arrives through the host, and without it a bitmap counts as one image.
 *
 * The pixels are the list's own, copied when an image is added, because a
 * program deletes the bitmap it added once the call returns: one bitmap
 * holding every image side by side at the list's own depth, and one
 * monochrome mask beside it when the list was made with ILC_MASK. A mask bit
 * is 1 where the image is transparent, and the image is black there, so that
 * drawing is two raster operations: AND the mask in, OR the image over it.
 * Every pixel moves through gdi32's own calls, handed in by the host; a build
 * without gdi32 behind it keeps the indices and draws nothing.
 *
 * How many images the bitmaps have room for is kept as Windows keeps it,
 * because ImageList_Write records it and sizes the bitmaps it writes by it
 * (Wine's test_imagelist_storage reads both back): one more than cInitial
 * at first, and when an addition would fill it, as many more as were added
 * or cGrow -- rounded up to a multiple of four -- whichever is more, plus one.
 */

import { guestFields } from '../../../system/port.js';
import { CLSID_IMAGELIST, createImageListObjects } from './imagelist-com.js';
import { STANDARD_STRIPS } from './strips.js';
import { wholeAddress } from '../common/pointers.js';
import { BITMAPINFOHEADER, BITMAP_LAYOUT } from '../gdi32/structs.js';
import { ICONINFO } from '../user32/structs.js';
import { IMAGEINFO, IMAGELISTDRAWPARAMS, fieldsIn } from './structs.js';
import { signed } from '../../../system/signature.js';

/** ImageList_Add and friends report failure with this, not with zero. */
const FAILED = -1;

/** ImageList_Create's flag for a list with a mask, and the bits that say its depth. */
const ILC_MASK = 0x0001;
const ILC_COLORMASK = 0x00fe;
const ILC_COLOR4 = 0x0004;
const ILC_COLOR24 = 0x0018;

/** ImageList_Copy exchanges the two images rather than copying one over the other. */
const ILCF_SWAP = 0x0001;

/**
 * How many overlay masks a list has (MSDN: fifteen since 4.71), and how many
 * of them ILHEAD records, its ovls being four words.
 */
const MAX_OVERLAYS = 15;
const SAVED_OVERLAYS = 4;

/** No overlay image is set, as a list starts. */
const E_NOINTERFACE = 0x80004002 | 0;
const E_POINTER = 0x80004003 | 0;
const CLASS_E_NOAGGREGATION = 0x80040110 | 0;
const CLASS_E_CLASSNOTAVAILABLE = 0x80040111 | 0;

const NO_OVERLAYS = Object.freeze(Array(MAX_OVERLAYS).fill(-1));

/** The bits of a drawing style that name an overlay, one-based. */
const ILD_OVERLAYMASK = 0x0f00;

/** The depths a list's image is written at; any other -- ILC_COLORDDB -- is 32. */
const DIB_DEPTHS = new Set([4, 8, 16, 24, 32]);

/**
 * The colour table a list of four bits a pixel starts with: the sixteen
 * colours of the VGA, as 0xRRGGBB. Wine's imagelist test reads it back from
 * Windows' (test_color_table), and so are the 256 below.
 */
const DEFAULT_COLORS_4 = Object.freeze([
    0x000000, 0x800000, 0x008000, 0x808000, 0x000080, 0x800080, 0x008080, 0xc0c0c0, 0x808080,
    0xff0000, 0x00ff00, 0xffff00, 0x0000ff, 0xff00ff, 0x00ffff, 0xffffff,
]);

/**
 * The colour table a list of eight bits a pixel starts with: the system's
 * eight darker colours, black, a 6x6x6 cube, a ramp of greys and the
 * system's brighter eight.
 */
const DEFAULT_COLORS_8 = Object.freeze([
    0x000000, 0x800000, 0x008000, 0x808000, 0x000080, 0x800080, 0x008080, 0xc0c0c0, 0x000000,
    0x000033, 0x000066, 0x000099, 0x0000cc, 0x0000ff, 0x003300, 0x003333, 0x003366, 0x003399,
    0x0033cc, 0x0033ff, 0x006600, 0x006633, 0x006666, 0x006699, 0x0066cc, 0x0066ff, 0x009900,
    0x009933, 0x009966, 0x009999, 0x0099cc, 0x0099ff, 0x00cc00, 0x00cc33, 0x00cc66, 0x00cc99,
    0x00cccc, 0x00ccff, 0x00ff00, 0x00ff33, 0x00ff66, 0x00ff99, 0x00ffcc, 0x00ffff, 0x330000,
    0x330033, 0x330066, 0x330099, 0x3300cc, 0x3300ff, 0x333300, 0x333333, 0x333366, 0x333399,
    0x3333cc, 0x3333ff, 0x336600, 0x336633, 0x336666, 0x336699, 0x3366cc, 0x3366ff, 0x339900,
    0x339933, 0x339966, 0x339999, 0x3399cc, 0x3399ff, 0x33cc00, 0x33cc33, 0x33cc66, 0x33cc99,
    0x33cccc, 0x33ccff, 0x33ff00, 0x33ff33, 0x33ff66, 0x33ff99, 0x33ffcc, 0x33ffff, 0x660000,
    0x660033, 0x660066, 0x660099, 0x6600cc, 0x6600ff, 0x663300, 0x663333, 0x663366, 0x663399,
    0x6633cc, 0x6633ff, 0x666600, 0x666633, 0x666666, 0x666699, 0x6666cc, 0x6666ff, 0x669900,
    0x669933, 0x669966, 0x669999, 0x6699cc, 0x6699ff, 0x66cc00, 0x66cc33, 0x66cc66, 0x66cc99,
    0x66cccc, 0x66ccff, 0x66ff00, 0x66ff33, 0x66ff66, 0x66ff99, 0x66ffcc, 0x66ffff, 0x990000,
    0x990033, 0x990066, 0x990099, 0x9900cc, 0x9900ff, 0x993300, 0x993333, 0x993366, 0x993399,
    0x9933cc, 0x9933ff, 0x996600, 0x996633, 0x996666, 0x996699, 0x9966cc, 0x9966ff, 0x999900,
    0x999933, 0x999966, 0x999999, 0x9999cc, 0x9999ff, 0x99cc00, 0x99cc33, 0x99cc66, 0x99cc99,
    0x99cccc, 0x99ccff, 0x99ff00, 0x99ff33, 0x99ff66, 0x99ff99, 0x99ffcc, 0x99ffff, 0xcc0000,
    0xcc0033, 0xcc0066, 0xcc0099, 0xcc00cc, 0xcc00ff, 0xcc3300, 0xcc3333, 0xcc3366, 0xcc3399,
    0xcc33cc, 0xcc33ff, 0xcc6600, 0xcc6633, 0xcc6666, 0xcc6699, 0xcc66cc, 0xcc66ff, 0xcc9900,
    0xcc9933, 0xcc9966, 0xcc9999, 0xcc99cc, 0xcc99ff, 0xcccc00, 0xcccc33, 0xcccc66, 0xcccc99,
    0xcccccc, 0xccccff, 0xccff00, 0xccff33, 0xccff66, 0xccff99, 0xccffcc, 0xccffff, 0xff0000,
    0xff0033, 0xff0066, 0xff0099, 0xff00cc, 0xff00ff, 0xff3300, 0xff3333, 0xff3366, 0xff3399,
    0xff33cc, 0xff33ff, 0xff6600, 0xff6633, 0xff6666, 0xff6699, 0xff66cc, 0xff66ff, 0xff9900,
    0xff9933, 0xff9966, 0xff9999, 0xff99cc, 0xff99ff, 0xffcc00, 0xffcc33, 0xffcc66, 0xffcc99,
    0xffcccc, 0xffccff, 0xffff00, 0xffff33, 0xffff66, 0xffff99, 0xffffcc, 0xffffff, 0x0a0a0a,
    0x141414, 0x1f1f1f, 0x292929, 0x333333, 0x3d3d3d, 0x474747, 0x525252, 0x5c5c5c, 0x666666,
    0x707070, 0x7a7a7a, 0x858585, 0x8f8f8f, 0x999999, 0xa3a3a3, 0xadadad, 0xb8b8b8, 0xc2c2c2,
    0xcccccc, 0xd6d6d6, 0xe0e0e0, 0xebebeb, 0xf5f5f5, 0x808080, 0xff0000, 0x00ff00, 0xffff00,
    0x0000ff, 0xff00ff, 0x00ffff, 0xffffff,
]);
const BI_RGB = 0;
const DIB_RGB_COLORS = 0;

/** LoadImage's type for a bitmap. */
const IMAGE_BITMAP = 0;

/** How an image is drawn. The blend flags are accepted and drawn as normal. */
const ILD_TRANSPARENT = 0x0001;
const ILD_MASK = 0x0010;
const ILD_IMAGE = 0x0020;
const ILD_ROP = 0x0040;

/** A colour that is none, and one that is the list's own. */
const CLR_NONE = 0xffffffff;
const CLR_DEFAULT = 0xff000000;
/** IImageList::GetItemFlags: an image with alpha of its own. */
const ILIF_ALPHA = 0x1;

/** Raster operations. DSna clears the destination where the source is set. */
const SRCCOPY = 0x00cc0020;
const SRCAND = 0x008800c6;
const SRCPAINT = 0x00ee0086;
const DSNA = 0x00220326;
const PATCOPY = 0x00f00021;
const BLACKNESS = 0x00000042;
const WHITENESS = 0x00ff0062;
const PSDPXAX = 0x00b8074a;

/**
 * @typedef {Object} ImageListHost
 * @property {import('../common/guest.js').Guest} guest  the guest's memory at the process's width
 * @property {{ publish: (object: any, interfaceId: string) => number }} [vtables]
 *           Where a list is published as the IImageList its handle is
 *           (`imagelist-com.js`). Absent, a handle is a number of the list's own
 *           and no COM call reaches it.
 * @property {(bitmap: number) => { width: number, height: number } | null} [bitmapSize]
 *           How large a bitmap handle is, for counting the images in a strip.
 *           Absent in a build without gdi32 behind it, and then a strip counts
 *           as the single image it can be sure of.
 * @property {(name: string) => ({ handler: (args: number[]) => any } | undefined)} [gdi32]
 *           gdi32's exports, which the list's pixels are copied and drawn with.
 * @property {(name: string) => ({ handler: (args: number[]) => any } | undefined)} [user32]
 *           user32's exports, which a list made out of a module's bitmap
 *           resource loads it with.
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {() => number} [ownInstance]  comctl32's own module handle, whose
 *           standard strips ImageList_LoadImage is asked for by resource id.
 * @property {ReturnType<typeof createImageLists>} [imageLists]  The lists to
 *           export, when the host built them itself to share with the
 *           controls that draw from them.
 * @property {(bytes: number) => number} [allocate]
 * @property {(address: number) => void} [release]
 *           Guest memory, which a list written to or read from a stream
 *           passes through: gdi32 exchanges a bitmap's bits only there.
 * @property {(entry: number, args: number[], thread?: unknown) => number | Promise<number>}
 *     [call]  Guest code called, which a stream's own methods are.
 * @property {() => unknown} [callerThread]
 */

/**
 * The fields of a list ILHEAD carries.
 *
 * @typedef {Object} ListFields
 * @property {number} cx @property {number} cy @property {number} flags
 * @property {number} count @property {number} max @property {number} grow
 * @property {number} background
 * @property {readonly number[]} overlays
 */

/**
 * A device-independent bitmap as a bitmap file in a block of guest memory:
 * room for the BITMAPFILEHEADER, then its BITMAPINFOHEADER and colour table
 * (`info` bytes), then its bits. Written to and read from a stream where it
 * lies; `release` gives the block back.
 *
 * @typedef {Object} Dib
 * @property {number} at @property {number} info @property {number} length
 * @property {() => void} release
 */

/** The BITMAPFILEHEADER a DIB's block keeps room for in front. */
export const FILE_HEADER = 14;

/**
 * Guest memory to pass a bitmap's bits to and from gdi32 in.
 *
 * @typedef {Object} Scratch
 * @property {(bytes: number) => number} allocate
 * @property {(address: number) => void} release
 */

/**
 * The lists, their exports, and what a control that shows their images asks
 * of them: an image's size, and an image drawn through its mask.
 *
 * @param {ImageListHost} host
 */
export function createImageLists(host){
    const { guest } = host;
    const { get, put, putInts, putPoint, putRect } = fieldsIn(guest);
    const [BITMAP, DRAWN, INFO, ICON] = [BITMAP_LAYOUT, IMAGELISTDRAWPARAMS, IMAGEINFO, ICONINFO]
        .map(layout=>layout.at(guest.pointerSize));
    /**
     * @typedef {Object} ImageList
     * @property {number} cx
     * @property {number} cy
     * @property {number} flags
     * @property {number} count     How many images it holds.
     * @property {number} max       How many its bitmaps have room for: cMaxImage.
     * @property {number} initial   cInitial, which SetIconSize starts it over from.
     * @property {number} grow      cGrow, at least one and rounded up to a multiple of four.
     * @property {number} image     The bitmap every image sits in, side by side.
     * @property {number} mask      Its monochrome mask, or 0 without ILC_MASK.
     * @property {number} background  What ILD_NORMAL fills behind the image.
     * @property {readonly number[]} overlays  The images the fifteen overlays are, or -1.
     * @property {number[] | null} [colors]  A list of four or eight bits a pixel's colour
     *     table, 0xRRGGBB: its image's, kept to make the image again when it grows.
     * @property {boolean} [colorsSet]  Whether its table was set, by ImageList_SetColorTable
     *     or by the first image brought to it empty with a table of its own: once set, later
     *     images, a list emptied included, leave it.
     * @property {boolean[]} [alpha]  For each image of a list of 32 bits, whether the bitmap
     *     it came from had alpha (ILIF_ALPHA).
     */

    /** @type {Map<number, ImageList>} */
    const lists = new Map();
    let nextHandle = 0x2000;

    /** What a drag in progress has been told, and reads back. */
    /**
     * `owned` is the list a cursor image was merged into the dragged one in,
     * which the drag holds and lets go of.
     */
    let drag = { list: 0, image: 0, dx: 0, dy: 0, window: 0, x: 0, y: 0, shown: true, owned: 0 };
    let dragging = false;

    /** @param {number} handle */
    const listOf = handle=>lists.get(handle >>> 0) ?? null;

    /** The lists as COM objects, where there is a bridge to publish them on. */
    const objects = host.vtables ? createImageListObjects({
        publish: (object, id)=>/** @type {NonNullable<ImageListHost['vtables']>} */ (host.vtables)
            .publish(object, id),
        flat: (name, args)=>/** @type {any} */ (functions)[name].handler(args),
        guest,
        divergence: host.divergence,
        initialize: (handle, cx, cy, flags, initial, grow)=>{
            const list = listOf(handle);
            return list !== null && cx > 0 && cy > 0 && setUp(list, cx, cy, flags, initial, grow);
        },
        itemFlags: (handle, index)=>{
            const list = listOf(handle);
            return list === null || index < 0 || index >= list.count ? null
                : list.alpha?.[index] ? ILIF_ALPHA : 0;
        },
    }) : null;

    /**
     * One of gdi32's exports called as a program would call it, or zero
     * without gdi32.
     *
     * @param {string} name @param {...number} args
     * @returns {number}
     */
    const gdi = (name, ...args)=>host.gdi32?.(name)?.handler(args) ?? 0;

    /**
     * Runs `action` with a memory DC of its own for each bitmap named, which
     * are selected into them, and deletes the DCs after.
     *
     * @template T
     * @param {number[]} bitmaps @param {(...dcs: number[]) => T} action
     * @returns {T}
     */
    const withDCs = (bitmaps, action)=>{
        const dcs = bitmaps.map(bitmap=>{
            const dc = gdi('CreateCompatibleDC', 0);
            gdi('SelectObject', dc, bitmap);
            return dc;
        });
        try
        {
            return action(...dcs);
        }
        finally
        {
            dcs.forEach(dc=>gdi('DeleteDC', dc));
        }
    };

    /**
     * How many images a bitmap holds for a list of this width.
     *
     * @param {ImageList} list
     * @param {number} bitmap
     */
    const countIn = (list, bitmap)=>{
        const size = host.bitmapSize?.(bitmap >>> 0) ?? null;
        if (!size || list.cx <= 0)
        {
            return 1;
        }
        return Math.max(1, Math.floor(size.width / list.cx));
    };

    /**
     * Gives the list's bitmaps room for `max` images, the first `keep` of
     * those it had carried over. False, and the list as it was, when the
     * bitmaps cannot be made that large.
     *
     * @param {ImageList} list @param {number} max @param {number} keep
     * @returns {boolean}
     */
    const resize = (list, max, keep)=>{
        if (!host.gdi32)
        {
            list.max = max;
            return true;
        }
        const width = list.cx * max;
        const masked = (list.flags & ILC_MASK) !== 0;
        const image = imageBitmap(list, width);
        const mask = masked ? gdi('CreateBitmap', width, list.cy, 1, 1, 0) : 0;
        if (image === 0 || (masked && mask === 0))
        {
            [image, mask].filter(bitmap=>bitmap !== 0)
                .forEach(bitmap=>gdi('DeleteObject', bitmap));
            return false;
        }
        /** @type {[number, number][]} */
        const pairs = [[list.image, image], [list.mask, mask]];
        for (const [from, to] of pairs)
        {
            if (from !== 0 && to !== 0 && keep > 0)
            {
                withDCs([to, from], (target, source)=>gdi('BitBlt', target, 0, 0,
                    list.cx * keep, list.cy, source, 0, 0, SRCCOPY));
            }
            if (from !== 0)
            {
                gdi('DeleteObject', from);
            }
        }
        Object.assign(list, { image, mask, max });
        return true;
    };

    /** The depth a list's image is at: its own, or 32 for ILC_COLORDDB. @param {ImageList} list */
    const depthOf = list=>{
        const depth = list.flags & ILC_COLORMASK;
        return DIB_DEPTHS.has(depth) ? depth : 32;
    };

    /**
     * A list's image of `width` pixels: a DIB section at the list's depth, as
     * Windows keeps it - a list of four or eight bits a pixel with its
     * colour table, the default one until it is given another - so what is
     * added is reduced to that depth and GetImageInfo's bitmap reads so.
     * Without guest memory to describe one in, a bitmap of 32 bits a pixel.
     *
     * @param {ImageList} list @param {number} width
     */
    const imageBitmap = (list, width)=>{
        const depth = depthOf(list);
        if (!host.allocate)
        {
            return gdi('CreateBitmap', width, list.cy, 1, 32, 0);
        }
        if (depth <= 8)
        {
            list.colors ??= [...(depth === 4 ? DEFAULT_COLORS_4 : DEFAULT_COLORS_8)];
        }
        const colors = depth <= 8 ? /** @type {number[]} */ (list.colors) : [];
        const info = new DataView(new ArrayBuffer(BITMAPINFOHEADER.SIZE + colors.length * 4));
        info.setUint32(0, BITMAPINFOHEADER.SIZE, true);
        info.setInt32(4, width, true);
        info.setInt32(8, list.cy, true);
        info.setUint16(12, 1, true);
        info.setUint16(14, depth, true);
        info.setUint32(16, BI_RGB, true);
        colors.forEach((rgb, index)=>info.setUint32(BITMAPINFOHEADER.SIZE + index * 4,
            rgb & 0xffffff, true));
        const at = host.allocate(info.byteLength);
        if (at === 0)
        {
            return 0;
        }
        try
        {
            guest.setBytes(at, new Uint8Array(info.buffer));
            return gdi('CreateDIBSection', 0, at, DIB_RGB_COLORS, 0, 0, 0);
        }
        finally
        {
            host.release?.(at);
        }
    };

    /**
     * Gives a list of four or eight bits a pixel `colors` from entry `start`
     * on, in its image's colour table and its own; how many were set.
     *
     * @param {ImageList} list @param {number} start @param {number[]} colors  0xRRGGBB
     */
    const setColors = (list, start, colors)=>{
        const depth = depthOf(list);
        const size = depth <= 8 ? 1 << depth : 0;
        const set = Math.max(0, Math.min(colors.length, size - start));
        if (set === 0)
        {
            return 0;
        }
        // A table set before the list has an image is the one it is made with.
        list.colors ??= [...(depth === 4 ? DEFAULT_COLORS_4 : DEFAULT_COLORS_8)];
        colors.slice(0, set).forEach((rgb, index)=>{
            /** @type {number[]} */ (list.colors)[start + index] = rgb & 0xffffff;
        });
        const at = host.allocate?.(set * 4) ?? 0;
        if (at !== 0 && list.image !== 0)
        {
            const quads = new DataView(new ArrayBuffer(set * 4));
            colors.slice(0, set).forEach((rgb, index)=>quads.setUint32(index * 4,
                rgb & 0xffffff, true));
            guest.setBytes(at, new Uint8Array(quads.buffer));
            withDCs([list.image], dc=>gdi('SetDIBColorTable', dc, start, set, at));
            host.release?.(at);
        }
        return set;
    };

    /**
     * A bitmap's own colour table, 0xRRGGBB, or null for one with none - a
     * device bitmap or a DIB of more than eight bits a pixel.
     *
     * @param {number} bitmap
     * @returns {number[] | null}
     */
    const colorsOf = bitmap=>{
        const at = host.allocate?.(256 * 4) ?? 0;
        if (at === 0)
        {
            return null;
        }
        try
        {
            const count = withDCs([bitmap], dc=>gdi('GetDIBColorTable', dc, 0, 256, at));
            if (count <= 0)
            {
                return null;
            }
            const colors = guestFields(guest, at, count * 4);
            return Array.from({ length: count }, (_, index)=>
                colors.getUint32(index * 4, true) & 0xffffff);
        }
        finally
        {
            host.release?.(at);
        }
    };

    /**
     * Makes room for `adding` more images, as Windows grows a list: not at
     * all while one place stays free after them, and otherwise by as many
     * as are added or by cGrow, whichever is more, and one besides.
     *
     * @param {ImageList} list @param {number} adding
     * @returns {boolean} false when the bitmaps could not grow
     */
    const makeRoom = (list, adding)=>list.count + adding < list.max
        || resize(list, list.max + Math.max(adding, list.grow) + 1, list.count);

    /**
     * A list as ImageList_Create makes one, or as ImageList_Read restores
     * one with the room its stream says it had; zero when its bitmaps
     * cannot be made.
     *
     * A list made with ILC_COLOR is a 4-bit list from the start: it is
     * written so, and Wine's test_imagelist_storage reads it back so.
     *
     * @param {number} cx @param {number} cy @param {number} flags
     * @param {number} initial @param {number} grow @param {number} [max]
     * @returns {number} its handle
     */
    const makeList = (cx, cy, flags, initial, grow, max = initial + 1)=>{
        /** @type {ImageList} */
        const list = { cx: 0, cy: 0, flags: 0, count: 0, max: 0, initial: 0, grow: 0, image: 0,
            mask: 0, background: CLR_NONE, overlays: NO_OVERLAYS };
        if (!setUp(list, cx, cy, flags, initial, grow, max))
        {
            return 0;
        }
        const handle = objects ? objects.make(forget) : nextHandle++;
        if (handle === 0)
        {
            freeBitmaps(list);
            return 0;
        }
        lists.set(handle, list);
        return handle;
    };

    /**
     * A list made empty at a size and depth: what ImageList_Create makes, and
     * what IImageList2::Initialize makes of a list again.
     *
     * @param {ImageList} list @param {number} cx @param {number} cy @param {number} flags
     * @param {number} initial @param {number} grow @param {number} [max]
     */
    const setUp = (list, cx, cy, flags, initial, grow, max = initial + 1)=>{
        const colour = (flags & ILC_COLORMASK) === 0 ? ILC_COLOR4 : 0;
        freeBitmaps(list);
        Object.assign(list, { cx, cy, flags: (flags | colour) >>> 0, count: 0, max: 0, initial,
            // A WORD, as it is kept and written.
            grow: (Math.max(grow, 1) + 3) & 0xfffc,
            image: 0, mask: 0, background: CLR_NONE, overlays: NO_OVERLAYS, colors: null });
        return resize(list, max, 0);
    };

    /** @param {ImageList} list */
    const freeBitmaps = list=>{
        [list.image, list.mask].filter(bitmap=>bitmap !== 0)
            .forEach(bitmap=>gdi('DeleteObject', bitmap));
        list.image = 0;
        list.mask = 0;
    };

    /** A list whose last reference went: its bitmaps with it. @param {number} handle */
    const forget = handle=>{
        const list = listOf(handle);
        if (list)
        {
            freeBitmaps(list);
            lists.delete(handle >>> 0);
        }
    };

    /**
     * Copies one image into its place in the list: from `bitmap` at `from`,
     * its mask from `mask` or, with none, from where `bitmap` is the colour
     * `key`, or else opaque; and blackens the image where the mask is set.
     *
     * @param {ImageList} list @param {number} index @param {number} bitmap
     * @param {number} from @param {number} mask @param {number | null} [key]
     */
    const place = (list, index, bitmap, from, mask, key = null)=>{
        const x = index * list.cx;
        (list.alpha ??= [])[index] = depthOf(list) === 32 && hasAlpha(list, bitmap, from);
        withDCs([list.image, bitmap], (target, source)=>gdi('BitBlt', target, x, 0, list.cx,
            list.cy, source, from, 0, SRCCOPY));
        if (list.mask === 0)
        {
            return;
        }
        withDCs([list.mask, mask !== 0 ? mask : bitmap], (target, source)=>{
            if (mask !== 0)
            {
                gdi('BitBlt', target, x, 0, list.cx, list.cy, source, from, 0, SRCCOPY);
            }
            else if (key !== null)
            {
                // Into monochrome, a colour source is 1 exactly where it is
                // its DC's background colour.
                gdi('SetBkColor', source, key);
                gdi('BitBlt', target, x, 0, list.cx, list.cy, source, from, 0, SRCCOPY);
            }
            else
            {
                gdi('PatBlt', target, x, 0, list.cx, list.cy, BLACKNESS);
            }
        });
        // Out of monochrome, a 1 is the destination's background colour,
        // white in a new DC: DSna clears the image under it.
        withDCs([list.image, list.mask], (target, source)=>gdi('BitBlt', target, x, 0, list.cx,
            list.cy, source, x, 0, DSNA));
    };

    /**
     * An icon's bitmaps for as long as `use` needs them, both 0 with no user32 to ask; -1 for a
     * handle that is no icon.
     *
     * @param {number} icon @param {(bitmaps: { color: number, mask: number }) => number} use
     */
    const withIcon = (icon, use)=>{
        const ask = host.user32?.('GetIconInfo');
        const info = ask ? host.allocate?.(ICON.SIZE) ?? 0 : 0;
        if (!ask || info === 0)
        {
            host.divergence?.('ImageList_ReplaceIcon', 'the pixels of the icon are not drawn');
            return use({ color: 0, mask: 0 });
        }
        try
        {
            if (ask.handler([icon, info]) === 0)
            {
                return -1;
            }
            const bitmaps = { color: get(info, ICON, 'hbmColor'),
                mask: get(info, ICON, 'hbmMask') };
            const answer = use(bitmaps);
            Object.values(bitmaps).filter(bitmap=>bitmap !== 0)
                .forEach(bitmap=>gdi('DeleteObject', bitmap));
            return answer;
        }
        finally
        {
            host.release?.(info);
        }
    };

    /**
     * An icon put in a place of the list, at the list's size. One without colours keeps them
     * in its mask bitmap's lower half.
     *
     * @param {ImageList} list @param {number} index @param {number} color @param {number} mask
     */
    const placeIcon = (list, index, color, mask)=>{
        const size = host.bitmapSize?.(mask);
        if (!size)
        {
            return;
        }
        const height = color === 0 ? size.height >> 1 : size.height;
        /** @param {number} source @param {number} top @param {number} depth */
        const sized = (source, top, depth)=>{
            const copy = gdi('CreateBitmap', list.cx, list.cy, 1, depth, 0);
            withDCs([copy, source], (to, from)=>gdi('StretchBlt', to, 0, 0, list.cx, list.cy,
                from, 0, top, size.width, height, SRCCOPY));
            return copy;
        };
        const copies = [color === 0 ? sized(mask, height, 1) : sized(color, 0, 32),
            sized(mask, 0, 1)];
        place(list, index, copies[0], 0, copies[1]);
        copies.forEach(copy=>gdi('DeleteObject', copy));
    };

    /**
     * Whether the image a bitmap of 32 bits a pixel holds at `from` has any
     * alpha: IImageList::GetItemFlags's ILIF_ALPHA, which a list of 32 bits
     * keeps for each image. A bitmap of fewer bits has none.
     *
     * @param {ImageList} list @param {number} bitmap @param {number} from
     */
    const hasAlpha = (list, bitmap, from)=>{
        const info = host.allocate?.(BITMAP.SIZE) ?? 0;
        if (info === 0)
        {
            return false;
        }
        /** @param {number} address @param {number} size */
        const anyAlpha = (address, size)=>guest.foldBytes(address, size, (found, offset, part)=>{
            if (!found)
            {
                for (let i = 3 - (offset & 3); i < part.length; i += 4)
                {
                    if (part[i] !== 0)
                    {
                        return true;
                    }
                }
            }
            return found;
        }, false);
        try
        {
            if (gdi('GetObjectA', bitmap, BITMAP.SIZE, info) === 0)
            {
                return false;
            }
            if (get(info, BITMAP, 'bmBitsPixel') !== 32)
            {
                return false;
            }
            const stride = get(info, BITMAP, 'bmWidthBytes');
            const rows = Math.min(Math.abs(get(info, BITMAP, 'bmHeight')), list.cy);
            const width = Math.min(list.cx, get(info, BITMAP, 'bmWidth') - from);
            const pointer = get(info, BITMAP, 'bmBits');
            if (pointer !== 0 && width > 0)
            {
                // A DIB section's bits are in memory: its rows read in place.
                for (let row = 0; row < rows; row++)
                {
                    if (anyAlpha(pointer + row * stride + from * 4, width * 4))
                    {
                        return true;
                    }
                }
                return false;
            }
            const size = list.cx * 4 * list.cy;
            const at = host.allocate?.(size) ?? 0;
            if (at === 0)
            {
                return false;
            }
            const copy = gdi('CreateBitmap', list.cx, list.cy, 1, 32, 0);
            withDCs([copy, bitmap], (target, source)=>gdi('BitBlt', target, 0, 0, list.cx,
                list.cy, source, from, 0, SRCCOPY));
            gdi('GetBitmapBits', copy, size, at);
            gdi('DeleteObject', copy);
            const found = anyAlpha(at, size);
            host.release?.(at);
            return found;
        }
        finally
        {
            host.release?.(info);
        }
    };

    /**
     * Adds every image a bitmap holds.
     *
     * @param {number} handle @param {number} bitmap @param {number} mask
     * @param {number | null} key
     */
    const add = (handle, bitmap, mask, key)=>{
        const list = listOf(handle);
        if (!list)
        {
            return FAILED;
        }
        const first = list.count;
        const count = countIn(list, bitmap);
        if (!makeRoom(list, count))
        {
            return FAILED;
        }
        if (host.gdi32 && (bitmap >>> 0) !== 0)
        {
            // The first images a list of a palette is given bring theirs,
            // once: a bitmap with a colour table, added to an empty list
            // whose table nothing set yet, puts its colours in the list's.
            const own = first === 0 && !list.colorsSet && depthOf(list) <= 8
                ? colorsOf(bitmap >>> 0) : null;
            if (own)
            {
                setColors(list, 0, own);
                list.colorsSet = true;
            }
            for (let at = 0; at < count; at++)
            {
                place(list, first + at, bitmap >>> 0, at * list.cx, mask >>> 0, key);
            }
        }
        list.count += count;
        return first;
    };

    /**
     * @typedef {Object} DrawRequest
     * @property {number} handle @property {number} index @property {number} hdc
     * @property {number} x @property {number} y
     * @property {number} [cx]  How much of the image, from xBitmap; 0 for all.
     * @property {number} [cy]
     * @property {number} [xBitmap] @property {number} [yBitmap]
     * @property {number} [background]  CLR_NONE, CLR_DEFAULT or a COLORREF.
     * @property {number} style
     * @property {number} [rop]  ILD_ROP's raster operation.
     */

    /**
     * Draws an image as ImageList_DrawIndirect does: through the mask onto
     * what is there, or onto the background colour when there is one; the
     * mask itself for ILD_MASK; the image alone for ILD_IMAGE, or when the
     * list has no mask; and by the caller's raster operation for ILD_ROP.
     *
     * @param {DrawRequest} request
     * @returns {boolean} false for no list, no such image or no DC
     */
    const drawImage = request=>{
        const list = listOf(request.handle);
        const index = request.index | 0;
        if (!list || index < 0 || index >= list.count || (request.hdc >>> 0) === 0)
        {
            return false;
        }
        if (!host.gdi32 || list.image === 0)
        {
            host.divergence?.('ImageList_Draw', 'an image list is not drawn without gdi32');
            return false;
        }
        const hdc = request.hdc >>> 0;
        const within = request.xBitmap ?? 0;
        const top = request.yBitmap ?? 0;
        const width = (request.cx ?? 0) > 0 ? Math.min(request.cx ?? 0, list.cx - within)
            : list.cx - within;
        const height = (request.cy ?? 0) > 0 ? Math.min(request.cy ?? 0, list.cy - top)
            : list.cy - top;
        const from = index * list.cx + within;
        /** @param {number} bitmap @param {number} rop */
        const blit = (bitmap, rop)=>withDCs([bitmap], source=>gdi('BitBlt', hdc, request.x,
            request.y, width, height, source, from, top, rop));
        const style = request.style >>> 0;
        if ((style & ILD_ROP) !== 0)
        {
            blit(list.image, request.rop ?? SRCCOPY);
            return true;
        }
        if (list.mask === 0 || (style & ILD_IMAGE) !== 0)
        {
            blit(list.image, SRCCOPY);
            return true;
        }
        // The mask goes onto the destination in black and white whatever
        // colours the DC has, so they are set for the blit and put back.
        const text = gdi('SetTextColor', hdc, 0x000000);
        const back = gdi('SetBkColor', hdc, 0xffffff);
        if ((style & ILD_MASK) !== 0)
        {
            blit(list.mask, SRCCOPY);
        }
        else
        {
            const background = (request.background ?? CLR_DEFAULT) >>> 0 === CLR_DEFAULT
                ? list.background
                : (request.background ?? CLR_NONE) >>> 0;
            if ((style & ILD_TRANSPARENT) === 0 && background !== CLR_NONE)
            {
                const brush = gdi('CreateSolidBrush', background);
                const previous = gdi('SelectObject', hdc, brush);
                gdi('PatBlt', hdc, request.x, request.y, width, height, PATCOPY);
                gdi('SelectObject', hdc, previous);
                gdi('DeleteObject', brush);
            }
            blit(list.mask, SRCAND);
            blit(list.image, SRCPAINT);
        }
        gdi('SetTextColor', hdc, text);
        gdi('SetBkColor', hdc, back);
        drawOverlay(list, request);
        return true;
    };

    /**
     * The overlay a style names drawn over the image, through its own mask,
     * when the list has one set for it.
     *
     * @param {ImageList} list @param {DrawRequest} request
     */
    const drawOverlay = (list, request)=>{
        const overlay = ((request.style >>> 0) & ILD_OVERLAYMASK) >>> 8;
        const image = overlay === 0 ? -1 : list.overlays[overlay - 1] ?? -1;
        if (image >= 0 && image < list.count)
        {
            drawImage({ ...request, index: image, style: ILD_TRANSPARENT, background: CLR_NONE });
        }
    };

    /**
     * One image laid into a merged list's only place at (x, y): its mask
     * ANDed into the merged mask, so a pixel either image covers is opaque,
     * and its pixels put where it is opaque. An index the list does not have
     * lays nothing, and the merge still succeeds (Wine's test_merge).
     *
     * @param {ImageList} into @param {ImageList} from @param {number} index
     * @param {number} x @param {number} y
     */
    const lay = (into, from, index, x, y)=>{
        if (index < 0 || index >= from.count || from.image === 0)
        {
            return;
        }
        const left = index * from.cx;
        if (from.mask !== 0)
        {
            // Out of monochrome a 1 -- transparent -- is a new DC's white, so
            // ANDing the mask clears exactly where the image is opaque.
            withDCs([into.mask, from.mask], (target, source)=>gdi('BitBlt', target, x, y,
                from.cx, from.cy, source, left, 0, SRCAND));
            withDCs([into.image, from.mask], (target, source)=>gdi('BitBlt', target, x, y,
                from.cx, from.cy, source, left, 0, SRCAND));
        }
        else
        {
            withDCs([into.mask], target=>gdi('PatBlt', target, x, y, from.cx, from.cy,
                BLACKNESS));
            withDCs([into.image], target=>gdi('PatBlt', target, x, y, from.cx, from.cy,
                BLACKNESS));
        }
        // A list's image is black where it is transparent, so ORing it in
        // leaves what is under its transparent part alone.
        withDCs([into.image, from.image], (target, source)=>gdi('BitBlt', target, x, y,
            from.cx, from.cy, source, left, 0, SRCPAINT));
    };

    /**
     * ImageList_Merge's list: one image, large enough for both, the second
     * offset by (dx, dy) from the first and drawn over it, at the deeper of
     * the two lists' depths and always with a mask.
     *
     * @param {number} first @param {number} firstIndex
     * @param {number} second @param {number} secondIndex
     * @param {number} dx @param {number} dy
     * @returns {number} its handle, or zero
     */
    const merge = (first, firstIndex, second, secondIndex, dx, dy)=>{
        const a = listOf(first);
        const b = listOf(second);
        if (!a || !b)
        {
            return 0;
        }
        const [x1, y1] = [Math.max(0, -dx), Math.max(0, -dy)];
        const [x2, y2] = [Math.max(0, dx), Math.max(0, dy)];
        const depth = Math.max(a.flags & ILC_COLORMASK, b.flags & ILC_COLORMASK);
        const handle = makeList(Math.max(x1 + a.cx, x2 + b.cx), Math.max(y1 + a.cy, y2 + b.cy),
            ILC_MASK | depth, 1, 1);
        const list = listOf(handle);
        if (!list)
        {
            return 0;
        }
        list.count = 1;
        if (host.gdi32 && list.image !== 0)
        {
            const width = list.cx * list.max;
            withDCs([list.image], target=>gdi('PatBlt', target, 0, 0, width, list.cy, BLACKNESS));
            withDCs([list.mask], target=>gdi('PatBlt', target, 0, 0, width, list.cy, WHITENESS));
            lay(list, a, firstIndex, x1, y1);
            lay(list, b, secondIndex, x2, y2);
        }
        return handle;
    };

    /** The list a drag merged a cursor image into, let go of with the drag. */
    const letGo = ()=>{
        if (drag.owned !== 0)
        {
            functions.ImageList_Destroy.handler([drag.owned]);
            drag = { ...drag, owned: 0 };
        }
    };

    /**
     * One of comctl32's standard strips, named as its own resource: a blank
     * bitmap of the strip's size, its pixels not being in this build. Null
     * for anything else.
     *
     * @param {number} instance @param {number} name
     */
    const ownStrip = (instance, name)=>{
        const own = host.ownInstance?.() ?? 0;
        const strip = /** @type {Record<number, { count: number, side: number }>} */ (
            STANDARD_STRIPS)[name >>> 0];
        if (own === 0 || (instance >>> 0) !== own || !strip)
        {
            return null;
        }
        host.divergence?.('ImageList_LoadImage', `comctl32's standard bitmap ${name >>> 0}`
            + ' is left blank');
        return gdi('CreateBitmap', strip.count * strip.side, strip.side, 1, 32, 0) >>> 0;
    };

    /**
     * ImageList_LoadImageA and W: one body, user32's LoadImage in the
     * spelling the name was given in; comctl32's own standard strips, which
     * are no module's resources here, made at their size.
     *
     * @param {'LoadImageA' | 'LoadImageW'} loader
     */
    const loadImage = loader=>({
        argBytes: 28,
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [instance, name, cx, grow, key, type, flags])=>{
            if ((type >>> 0) !== IMAGE_BITMAP)
            {
                host.divergence?.(`ImageList_${loader}`,
                    `an image list of type ${type >>> 0} is not loaded: only a bitmap's`);
                return 0;
            }
            const bitmap = ownStrip(instance, name)
                ?? (host.user32?.(loader)?.handler([instance, name, IMAGE_BITMAP, 0, 0, flags])
                    ?? 0) >>> 0;
            const size = bitmap === 0 ? null : host.bitmapSize?.(bitmap) ?? null;
            if (!size || size.height <= 0)
            {
                if (bitmap !== 0)
                {
                    gdi('DeleteObject', bitmap);
                }
                return 0;
            }
            const width = (cx | 0) > 0 ? cx | 0 : size.height;
            const masked = (key >>> 0) !== CLR_NONE;
            const handle = functions.ImageList_Create.handler([width, size.height,
                ILC_COLOR24 | (masked ? ILC_MASK : 0),
                Math.max(1, Math.floor(size.width / width)), grow]);
            if (handle !== 0)
            {
                add(handle, bitmap, 0, masked ? key >>> 0 : null);
            }
            gdi('DeleteObject', bitmap);
            return handle;
        },
    });

    const functions = {
        /**
         * The list is the object: IImageList, IImageList2 and IUnknown are its
         * handle, referenced once more.
         */
        HIMAGELIST_QueryInterface: {
            sig: 'HRESULT HIMAGELIST_QueryInterface(HIMAGELIST himl, REFIID riid, void **ppv)',
            /** @param {number[]} args */
            handler: ([handle, riid, out])=>(objects ? objects.queryInterface(handle, riid, out)
                : E_NOINTERFACE),
        },

        /**
         * CLSID_ImageList without COM's registry: an empty list, sized by
         * IImageList2::Initialize. No aggregation.
         */
        ImageList_CoCreateInstance: {
            sig: 'HRESULT ImageList_CoCreateInstance(REFCLSID rclsid, const IUnknown *punkOuter, '
                + 'REFIID riid, void **ppv)',
            /** @param {number[]} args */
            handler: ([clsid, outer, riid, out])=>{
                if (!objects)
                {
                    return E_NOINTERFACE;
                }
                if (wholeAddress(out) === 0)
                {
                    return E_POINTER;
                }
                if (wholeAddress(outer) !== 0)
                {
                    return CLASS_E_NOAGGREGATION;
                }
                if (objects.guidAt(clsid) !== CLSID_IMAGELIST)
                {
                    return CLASS_E_CLASSNOTAVAILABLE;
                }
                return objects.handOut(makeList(1, 1, 0, 0, 1), riid, out);
            },
        },

        ImageList_Create: {
            sig: 'HIMAGELIST ImageList_Create(int cx, int cy, UINT flags, int cInitial, int cGrow)',
            /** @param {number[]} args */
            handler: ([cx, cy, flags, initial, grow])=>{
                if ((cx | 0) <= 0 || (cy | 0) <= 0)
                {
                    return 0;
                }
                return makeList(cx | 0, cy | 0, flags >>> 0, Math.max(initial | 0, 0), grow | 0);
            },
        },

        /**
         * A bitmap resource cut into images cx wide -- as wide as it is high
         * for a cx of 0 -- and masked where it is the colour named, unless that
         * is CLR_NONE. The bitmap is loaded and let go of; the list keeps its
         * copy. An icon or a cursor resource is not loaded.
         */
        ImageList_LoadImageA: signed(
            'HIMAGELIST ImageList_LoadImageA(HINSTANCE hi, '
                + 'LPCSTR lpbmp, int cx, int cGrow, COLORREF crMask, UINT uType, UINT uFlags)',
            loadImage('LoadImageA')),
        ImageList_LoadImageW: signed(
            'HIMAGELIST ImageList_LoadImageW(HINSTANCE hi, '
                + 'LPCWSTR lpbmp, int cx, int cGrow, COLORREF crMask, UINT uType, UINT uFlags)',
            loadImage('LoadImageW')),

        /** Its bitmaps go with it. */
        ImageList_Destroy: {
            sig: 'BOOL ImageList_Destroy(HIMAGELIST himl)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                if (!listOf(handle))
                {
                    return 0;
                }
                // A list is a COM object: Destroy lets go of one reference,
                // and the list goes with the last (Wine's test_iimagelist).
                const object = objects?.objectOf(handle);
                if (object)
                {
                    object.release();
                }
                else
                {
                    forget(handle);
                }
                return 1;
            },
        },

        /**
         * Answer with the index of the *first* image added, which is what a
         * caller keeps when it adds several at once. The bitmaps are copied
         * and stay the caller's; AddMasked's mask is where the image is the
         * colour named.
         */
        ImageList_Add: {
            sig: 'int ImageList_Add(HIMAGELIST himl, HBITMAP hbmImage, HBITMAP hbmMask)',
            /** @param {number[]} args */
            handler: ([handle, bitmap, mask])=>add(handle, bitmap, mask ?? 0, null),
        },
        ImageList_AddMasked: {
            sig: 'int ImageList_AddMasked(HIMAGELIST himl, HBITMAP hbmImage, COLORREF crMask)',
            /** @param {number[]} args */
            handler: ([handle, bitmap, key])=>add(handle, bitmap, 0, key >>> 0),
        },

        ImageList_Replace: {
            sig: 'BOOL ImageList_Replace(HIMAGELIST, int i, HBITMAP, HBITMAP)',
            /** @param {number[]} args */
            handler: ([handle, index, bitmap, mask])=>{
                const list = listOf(handle);
                if (!list || (index | 0) < 0 || (index | 0) >= list.count)
                {
                    return 0;
                }
                if (host.gdi32 && (bitmap >>> 0) !== 0)
                {
                    place(list, index | 0, bitmap >>> 0, 0, (mask ?? 0) >>> 0);
                }
                return 1;
            },
        },

        /**
         * An icon into place i, or appended when i is -1; the index it went to,
         * or -1.
         */
        ImageList_ReplaceIcon: {
            sig: 'int ImageList_ReplaceIcon(HIMAGELIST himl, int i, HICON hicon)',
            /** @param {number[]} args */
            handler: ([handle, index, icon])=>{
                const list = listOf(handle);
                const at = index | 0;
                if (!list || (icon >>> 0) === 0 || at < -1 || at >= list.count)
                {
                    return -1;
                }
                return withIcon(icon, ({ color, mask })=>{
                    if (at === -1 && !makeRoom(list, 1))
                    {
                        return -1;
                    }
                    const placed = at === -1 ? list.count++ : at;
                    placeIcon(list, placed, color, mask);
                    return placed;
                });
            },
        },

        /**
         * The images after it move down one; -1 removes them all, and leaves
         * room for cGrow (Wine's test_imagelist_storage).
         */
        ImageList_Remove: {
            sig: 'BOOL ImageList_Remove(HIMAGELIST himl, int i)',
            /** @param {number[]} args */
            handler: ([handle, index])=>{
                const list = listOf(handle);
                if (!list || (index | 0) < -1 || (index | 0) >= list.count)
                {
                    return 0;
                }
                if ((index | 0) === -1)
                {
                    list.count = 0;
                    list.alpha = [];
                    resize(list, list.grow, 0);
                    return 1;
                }
                list.alpha?.splice(index | 0, 1);
                const at = (index | 0) * list.cx;
                for (const bitmap of [list.image, list.mask].filter(held=>held !== 0))
                {
                    withDCs([bitmap], dc=>gdi('BitBlt', dc, at, 0, (list.count - 1) * list.cx - at,
                        list.cy, dc, at + list.cx, 0, SRCCOPY));
                }
                list.count--;
                return 1;
            },
        },

        ImageList_GetImageCount: {
            sig: 'int ImageList_GetImageCount(HIMAGELIST himl)',
            /** @param {number[]} args */
            handler: ([handle])=>listOf(handle)?.count ?? 0,
        },

        ImageList_GetIconSize: {
            sig: 'BOOL ImageList_GetIconSize(HIMAGELIST himl, int *cx, int *cy)',
            /** @param {number[]} args */
            handler: ([handle, cx, cy])=>{
                const list = listOf(handle);
                if (!list || wholeAddress(cx) === 0 || wholeAddress(cy) === 0)
                {
                    return 0;
                }
                putInts(cx, [list.cx]);
                putInts(cy, [list.cy]);
                return 1;
            },
        },

        /**
         * A new image size empties the list -- no image is cut or stretched
         * to fit -- and it starts over with the room it was made with and no
         * overlays. A size of nothing is refused, as ImageList_Create refuses
         * it, and so is one too large for its bitmaps; either leaves the list
         * as it was.
         */
        ImageList_SetIconSize: {
            sig: 'BOOL ImageList_SetIconSize(HIMAGELIST himl, int cx, int cy)',
            /** @param {number[]} args */
            handler: ([handle, cx, cy])=>{
                const list = listOf(handle);
                if (!list || (cx | 0) <= 0 || (cy | 0) <= 0)
                {
                    return 0;
                }
                const before = { cx: list.cx, cy: list.cy };
                Object.assign(list, { cx: cx | 0, cy: cy | 0 });
                if (!resize(list, list.initial + 1, 0))
                {
                    Object.assign(list, before);
                    return 0;
                }
                Object.assign(list, { count: 0, overlays: NO_OVERLAYS });
                return 1;
            },
        },

        /**
         * The list is cut to that many images or grown to it, and keeps room
         * for one more (Wine's test_imagelist_storage). The images it keeps
         * are its first; the places it gains are blank until the program
         * replaces them, as it is documented to: transparent in a masked list.
         */
        ImageList_SetImageCount: {
            sig: 'BOOL ImageList_SetImageCount(HIMAGELIST himl, UINT uNewCount)',
            /** @param {number[]} args */
            handler: ([handle, count])=>{
                const list = listOf(handle);
                const wanted = count >>> 0;
                if (!list || !resize(list, wanted + 1, Math.min(list.count, wanted)))
                {
                    return 0;
                }
                if (host.gdi32 && list.mask !== 0 && wanted > list.count)
                {
                    withDCs([list.mask], target=>gdi('PatBlt', target, list.count * list.cx, 0,
                        (wanted - list.count) * list.cx, list.cy, WHITENESS));
                }
                list.count = wanted;
                return 1;
            },
        },

        /**
         * What ILD_NORMAL draws behind an image's transparent pixels; CLR_NONE,
         * the default, draws nothing there.
         */
        ImageList_SetBkColor: {
            sig: 'COLORREF ImageList_SetBkColor(HIMAGELIST himl, COLORREF clrBk)',
            /** @param {number[]} args */
            handler: ([handle, color])=>{
                const list = listOf(handle);
                if (!list)
                {
                    return CLR_NONE;
                }
                const previous = list.background;
                list.background = color >>> 0;
                return previous;
            },
        },
        ImageList_GetBkColor: {
            sig: 'COLORREF ImageList_GetBkColor(HIMAGELIST himl)',
            /** @param {number[]} args */
            handler: ([handle])=>listOf(handle)?.background ?? CLR_NONE,
        },

        /**
         * The drag is state, and the only thing that reads it is the rest of
         * this family. Beginning one on an index the list does not have is the
         * failure a caller checks.
         */
        ImageList_BeginDrag: {
            sig: 'BOOL ImageList_BeginDrag(HIMAGELIST, int iTrack, int dxHotspot, int dyHotspot)',
            /** @param {number[]} args */
            handler: ([handle, track, dx, dy])=>{
                const list = listOf(handle);
                if (!list || (track | 0) < 0 || (track | 0) >= list.count)
                {
                    return 0;
                }
                letGo();
                drag = {
                    list: handle >>> 0, image: track | 0, dx: dx | 0, dy: dy | 0,
                    window: 0, x: 0, y: 0, shown: true, owned: 0,
                };
                dragging = true;
                return 1;
            },
        },

        ImageList_EndDrag: {
            sig: 'void ImageList_EndDrag(void)',
            handler: ()=>{
                dragging = false;
                letGo();
                return 0;
            },
        },

        ImageList_DragEnter: {
            sig: 'BOOL ImageList_DragEnter(HWND hwndLock, int x, int y)',
            /** @param {number[]} args */
            handler: ([window, x, y])=>{
                if (!dragging)
                {
                    return 0;
                }
                drag = { ...drag, window: window >>> 0, x: x | 0, y: y | 0 };
                return 1;
            },
        },

        ImageList_DragLeave: {
            sig: 'BOOL ImageList_DragLeave(HWND hwndLock)',
            handler: ()=>{
                drag = { ...drag, window: 0 };
                return dragging ? 1 : 0;
            },
        },

        ImageList_DragMove: {
            sig: 'BOOL ImageList_DragMove(int x, int y)',
            /** @param {number[]} args */
            handler: ([x, y])=>{
                if (!dragging)
                {
                    return 0;
                }
                drag = { ...drag, x: x | 0, y: y | 0 };
                return 1;
            },
        },

        ImageList_DragShowNolock: {
            sig: 'BOOL ImageList_DragShowNolock(BOOL fShow)',
            /** @param {number[]} args */
            handler: ([show])=>{
                drag = { ...drag, shown: (show | 0) !== 0 };
                return dragging ? 1 : 0;
            },
        },

        /**
         * What the drag family has been told, read back. Both pointers are
         * optional, which is the only reason the state above is kept at all --
         * a caller asks where the drag thinks it is.
         */
        ImageList_GetDragImage: {
            sig: 'HIMAGELIST ImageList_GetDragImage(POINT *ppt, POINT *pptHotspot)',
            /** @param {number[]} args */
            handler: ([point, hotspot])=>{
                if (!dragging)
                {
                    return 0;
                }
                if (wholeAddress(point) !== 0)
                {
                    putPoint(point, drag);
                }
                if (wholeAddress(hotspot) !== 0)
                {
                    putPoint(hotspot, { x: drag.dx, y: drag.dy });
                }
                return drag.owned || drag.list;
            },
        },

        /**
         * One drawing, three spellings: ImageList_Draw takes the list's own
         * background colour, DrawEx names one and how much of the image,
         * DrawIndirect names everything, a raster operation included, in a
         * structure no smaller than its version-3 size (Wine's
         * test_DrawIndirect). No list, no DC or an index past the end fails.
         */
        ImageList_Draw: {
            sig: 'BOOL ImageList_Draw(HIMAGELIST, int i, HDC, int x, int y, UINT fStyle)',
            /** @param {number[]} args */
            handler: ([handle, index, hdc, x, y, style])=>(drawImage({
                handle, index, hdc, x: x | 0, y: y | 0, style,
            }) ? 1 : 0),
        },
        ImageList_DrawEx: {
            sig: 'BOOL ImageList_DrawEx(HIMAGELIST, int i, HDC, int x, int y, int dx, int dy, '
                + 'COLORREF rgbBk, COLORREF rgbFg, UINT fStyle)',
            /** @param {number[]} args */
            handler: ([handle, index, hdc, x, y, dx, dy, background, , style])=>(drawImage({
                handle, index, hdc, x: x | 0, y: y | 0, cx: dx | 0, cy: dy | 0,
                background: background >>> 0, style,
            }) ? 1 : 0),
        },
        ImageList_DrawIndirect: {
            sig: 'BOOL ImageList_DrawIndirect(IMAGELISTDRAWPARAMS *pimldp)',
            /** @param {number[]} args */
            handler: ([params])=>{
                if (wholeAddress(params) === 0)
                {
                    return 0;
                }
                /** @param {string} name */
                const field = name=>get(wholeAddress(params), DRAWN, name);
                // Its third version ends with dwRop.
                if (field('cbSize') < DRAWN.fState)
                {
                    return 0;
                }
                return drawImage({
                    handle: field('himl'),
                    index: field('i'),
                    hdc: field('hdcDst'),
                    x: field('x'),
                    y: field('y'),
                    cx: field('cx'),
                    cy: field('cy'),
                    xBitmap: field('xBitmap'),
                    yBitmap: field('yBitmap'),
                    background: field('rgbBk'),
                    style: field('fStyle'),
                    rop: field('dwRop'),
                }) ? 1 : 0;
            },
        },

        /**
         * A new list of one image: the second drawn over the first at
         * (dx, dy) from it, as large as both together. An image either list
         * does not have is left out rather than refused (Wine's test_merge);
         * only a list that is not one fails.
         */
        ImageList_Merge: {
            sig: 'HIMAGELIST ImageList_Merge(HIMAGELIST himl1, int i1, HIMAGELIST himl2, int i2, '
                + 'int dx, int dy)',
            /** @param {number[]} args */
            handler: ([first, firstIndex, second, secondIndex, dx, dy])=>merge(first,
                firstIndex | 0, second, secondIndex | 0, dx | 0, dy | 0),
        },

        /**
         * The image being dragged, with a cursor's image merged over it at
         * the offset given: the drag's image becomes that merged list, as
         * large as both, and its hot spot stays where BeginDrag put it (Wine's
         * test_hotspot). Each call merges from the image the drag began with,
         * so a cursor that changes does not pile up. No drag is FALSE.
         */
        ImageList_SetDragCursorImage: {
            sig: 'BOOL ImageList_SetDragCursorImage(HIMAGELIST himlDrag, int iDrag, '
                + 'int dxHotspot, int dyHotspot)',
            /** @param {number[]} args */
            handler: ([cursor, index, dx, dy])=>{
                if (!dragging)
                {
                    return 0;
                }
                const merged = merge(drag.list, drag.image, cursor, index | 0, dx | 0, dy | 0);
                if (merged === 0)
                {
                    return 0;
                }
                letGo();
                drag = { ...drag, owned: merged };
                return 1;
            },
        },

        /**
         * Names an image as one of the list's fifteen overlay masks, which a
         * drawing style picks with INDEXTOOVERLAYMASK and draws over the image
         * through its own mask; -1 clears it. An overlay out of 1..15, or an
         * image the list does not have, is refused.
         */
        ImageList_SetOverlayImage: {
            sig: 'BOOL ImageList_SetOverlayImage(HIMAGELIST himl, int iImage, int iOverlay)',
            /** @param {number[]} args */
            handler: ([handle, image, overlay])=>{
                const list = listOf(handle);
                const at = overlay | 0;
                const index = image | 0;
                if (!list || at < 1 || at > MAX_OVERLAYS || index < -1 || index >= list.count)
                {
                    return 0;
                }
                list.overlays = list.overlays.map((held, slot)=>(slot === at - 1 ? index : held));
                return 1;
            },
        },

        /**
         * A list of its own with the same images, room, growth, background and
         * overlays.
         */
        ImageList_Duplicate: {
            sig: 'HIMAGELIST ImageList_Duplicate(HIMAGELIST himl)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                const list = listOf(handle);
                if (!list)
                {
                    return 0;
                }
                const copy = makeList(list.cx, list.cy, list.flags, list.initial, list.grow,
                    list.max);
                const made = listOf(copy);
                if (!made)
                {
                    return 0;
                }
                Object.assign(made, { count: list.count, background: list.background,
                    overlays: [...list.overlays] });
                /** @type {[number, number][]} */
                const pairs = [[made.image, list.image], [made.mask, list.mask]];
                for (const [to, from] of pairs.filter(([a, b])=>a !== 0 && b !== 0))
                {
                    withDCs([to, from], (target, source)=>gdi('BitBlt', target, 0, 0,
                        list.cx * list.max, list.cy, source, 0, 0, SRCCOPY));
                }
                return copy;
            },
        },

        /** The ILC_ flags it was made with. */
        ImageList_GetFlags: {
            sig: 'DWORD ImageList_GetFlags(HIMAGELIST himl)',
            /** @param {number[]} args */
            handler: ([handle])=>listOf(handle)?.flags ?? 0,
        },

        /**
         * An image copied over another of the same list (ILCF_MOVE), or the
         * two exchanged (ILCF_SWAP), masks with them. Between two lists, or
         * at an index past the end, it is refused, as the documentation says
         * the call works within one list.
         */
        ImageList_Copy: {
            sig: 'BOOL ImageList_Copy(HIMAGELIST himlDst, int iDst, HIMAGELIST himlSrc, '
                + 'int iSrc, UINT uFlags)',
            /** @param {number[]} args */
            handler: ([destination, to, source, from, flags])=>{
                const list = listOf(source);
                if (!list || destination >>> 0 !== source >>> 0
                    || [to, from].some(index=>(index | 0) < 0 || (index | 0) >= list.count))
                {
                    return 0;
                }
                const blit = (/** @type {number} */ bitmap, /** @type {number} */ x,
                    /** @type {number} */ y)=>withDCs([bitmap], dc=>gdi('BitBlt', dc,
                    x * list.cx, 0, list.cx, list.cy, dc, y * list.cx, 0, SRCCOPY));
                for (const bitmap of [list.image, list.mask].filter(b=>b !== 0))
                {
                    if (flags & ILCF_SWAP)
                    {
                        // Through a spare place one image wide, made for the swap.
                        const spare = gdi('CreateBitmap', list.cx, list.cy, 1,
                            bitmap === list.mask ? 1 : 32, 0);
                        withDCs([spare, bitmap], (keep, strip)=>{
                            gdi('BitBlt', keep, 0, 0, list.cx, list.cy, strip, (to | 0) * list.cx,
                                0, SRCCOPY);
                            gdi('BitBlt', strip, (to | 0) * list.cx, 0, list.cx, list.cy, strip,
                                (from | 0) * list.cx, 0, SRCCOPY);
                            gdi('BitBlt', strip, (from | 0) * list.cx, 0, list.cx, list.cy, keep,
                                0, 0, SRCCOPY);
                        });
                        gdi('DeleteObject', spare);
                    }
                    else
                    {
                        blit(bitmap, to | 0, from | 0);
                    }
                }
                return 1;
            },
        },

        /**
         * #390
         *
         * The palette of a list of four or eight bits a pixel, its image's
         * colour table: how many entries were set, none for a list of more.
         */
        '#390': {
            sig: 'UINT ImageList_SetColorTable(HIMAGELIST himl, UINT uStartIndex, UINT cEntries, '
                + 'const RGBQUAD *prgb)',
            /** @param {number[]} args */
            handler: ([handle, start, entries, quads])=>{
                const list = listOf(handle);
                if (!list || depthOf(list) > 8 || (quads >>> 0) === 0)
                {
                    return 0;
                }
                const size = 1 << depthOf(list);
                const wanted = Math.max(0, Math.min(entries >>> 0, size - (start >>> 0)));
                list.colorsSet = true;
                // Each RGBQUAD read where it lies: blue, green, red, the reserved byte dropped.
                return setColors(list, start >>> 0, Array.from({ length: wanted },
                    (_, index)=>guest.u32(quads + index * 4) & 0xffffff));
            },
        },

        /** The list's own bitmap and mask, and where in them the image is. */
        ImageList_GetImageInfo: {
            sig: 'BOOL ImageList_GetImageInfo(HIMAGELIST, int i, IMAGEINFO *)',
            /** @param {number[]} args */
            handler: (args = [])=>{
                const [handle, index, info] = args;
                const list = listOf(handle ?? 0);
                if (!list || (index | 0) < 0 || (index | 0) >= list.count
                    || (info >>> 0) === 0 || list.image === 0)
                {
                    return 0;
                }
                const left = (index | 0) * list.cx;
                const at = wholeAddress(info);
                Object.entries({ hbmImage: list.image, hbmMask: list.mask, Unused1: 0, Unused2: 0 })
                    .forEach(([name, value])=>put(at, INFO, name, value));
                putRect(at + INFO.rcImage, { left, top: 0, right: left + list.cx,
                    bottom: list.cy });
                return 1;
            },
        },
    };

    /**
     * An image as a disabled toolbar button shows it, embossed: its dark
     * pixels -- every one neither the face colour nor the highlight, and not
     * transparent -- drawn in the highlight a pixel down and to the right,
     * and in the shadow over that.
     *
     * @param {number} handle @param {number} index @param {number} hdc
     * @param {number} x @param {number} y
     * @param {{ face: number, light: number, shadow: number }} colors
     * @returns {boolean} false for no list, no such image or no DC
     */
    const drawEmbossed = (handle, index, hdc, x, y, colors)=>{
        const list = listOf(handle);
        if (!list || !host.gdi32 || list.image === 0 || (index | 0) < 0
            || (index | 0) >= list.count || (hdc >>> 0) === 0)
        {
            return false;
        }
        const from = (index | 0) * list.cx;
        // Into monochrome a colour source is 1 where it is its background
        // colour: the face, then the highlight, then the transparent part.
        const shape = gdi('CreateBitmap', list.cx, list.cy, 1, 1, 0);
        withDCs([shape, list.image], (target, source)=>{
            gdi('SetBkColor', source, colors.face);
            gdi('BitBlt', target, 0, 0, list.cx, list.cy, source, from, 0, SRCCOPY);
            gdi('SetBkColor', source, colors.light);
            gdi('BitBlt', target, 0, 0, list.cx, list.cy, source, from, 0, SRCPAINT);
        });
        if (list.mask !== 0)
        {
            withDCs([shape, list.mask], (target, source)=>gdi('BitBlt', target, 0, 0, list.cx,
                list.cy, source, from, 0, SRCPAINT));
        }
        // Out of monochrome a 0 is the text colour: black, so PSDPxax puts the
        // brush where the shape is 0 and leaves the rest.
        const text = gdi('SetTextColor', hdc, 0x000000);
        const back = gdi('SetBkColor', hdc, 0xffffff);
        withDCs([shape], source=>{
            for (const [offset, rgb] of [[1, colors.light], [0, colors.shadow]])
            {
                const brush = gdi('CreateSolidBrush', rgb);
                const previous = gdi('SelectObject', hdc, brush);
                gdi('BitBlt', hdc, x + offset, y + offset, list.cx, list.cy, source, 0, 0,
                    PSDPXAX);
                gdi('SelectObject', hdc, previous);
                gdi('DeleteObject', brush);
            }
        });
        gdi('SetTextColor', hdc, text);
        gdi('SetBkColor', hdc, back);
        gdi('DeleteObject', shape);
        return true;
    };

    /**
     * One of a list's bitmaps as a DIB of `columns` images a row, room for
     * every place the list has, read out through gdi32 at `depth` bits a
     * pixel; null when there is no guest memory for it. A build without
     * gdi32 has no pixels to give, and gives a blank DIB of the same shape.
     *
     * @param {ImageList} list @param {number} source @param {number} depth
     * @param {number} columns @param {Scratch} scratch
     * @returns {Dib | null}
     */
    const saveDib = (list, source, depth, columns, scratch)=>{
        const width = list.cx * columns;
        const height = list.cy * Math.ceil(list.max / columns);
        const stride = ((width * depth + 31) >>> 5) * 4;
        const infoSize = BITMAPINFOHEADER.SIZE + (depth <= 8 ? (1 << depth) * 4 : 0);
        const total = infoSize + stride * height;
        const block = scratch.allocate(FILE_HEADER + total);
        if (block === 0)
        {
            return null;
        }
        let kept = false;
        try
        {
            const info = block + FILE_HEADER;
            guest.fill(block, 0, FILE_HEADER + total);
            Object.entries({ biSize: BITMAPINFOHEADER.SIZE, biWidth: width, biHeight: height,
                biPlanes: 1, biBitCount: depth, biCompression: BI_RGB,
                biSizeImage: stride * height })
                .forEach(([name, value])=>put(info, BITMAPINFOHEADER, name, value));
            if (host.gdi32 && source !== 0)
            {
                const grid = gdi('CreateBitmap', width, height, 1, depth === 1 ? 1 : 32, 0);
                withDCs([grid, source], (target, from)=>{
                    for (let index = 0; index < list.count; index++)
                    {
                        gdi('BitBlt', target, (index % columns) * list.cx,
                            Math.floor(index / columns) * list.cy, list.cx, list.cy, from,
                            index * list.cx, 0, SRCCOPY);
                    }
                });
                const dc = gdi('CreateCompatibleDC', 0);
                gdi('GetDIBits', dc, grid, 0, height, info + infoSize, info, DIB_RGB_COLORS);
                gdi('DeleteDC', dc);
                gdi('DeleteObject', grid);
            }
            // The block itself is handed over, the stream written from it.
            kept = true;
            return { at: block, info: infoSize, length: FILE_HEADER + total,
                release: ()=>scratch.release(block) };
        }
        finally
        {
            if (!kept)
            {
                scratch.release(block);
            }
        }
    };

    /**
     * A DIB of images laid `columns` a row put into one of a list's bitmaps,
     * a strip, as many images as the list counts. The columns are as many
     * as the DIB is wide for.
     *
     * @param {ImageList} list @param {number} target @param {Dib} dib
     * @returns {boolean}
     */
    const restoreDib = (list, target, dib)=>{
        if (!host.gdi32 || target === 0)
        {
            return true;
        }
        // Put into the list from the block it was read into, where it lies.
        const info = dib.at + FILE_HEADER;
        const width = get(info, BITMAPINFOHEADER, 'biWidth');
        const height = Math.abs(get(info, BITMAPINFOHEADER, 'biHeight'));
        const grid = gdi('CreateBitmap', width, height, 1, target === list.mask ? 1 : 32, 0);
        const dc = gdi('CreateCompatibleDC', 0);
        gdi('SetDIBits', dc, grid, 0, height, info + dib.info, info, DIB_RGB_COLORS);
        gdi('DeleteDC', dc);
        const columns = Math.max(1, Math.floor(width / list.cx));
        withDCs([target, grid], (into, from)=>{
            for (let index = 0; index < list.count; index++)
            {
                gdi('BitBlt', into, index * list.cx, 0, list.cx, list.cy, from,
                    (index % columns) * list.cx, Math.floor(index / columns) * list.cy, SRCCOPY);
            }
        });
        gdi('DeleteObject', grid);
        return true;
    };

    return {
        functions,
        drawEmbossed,
        /**
         * An image list's image size, or null for a handle that is no list:
         * what a version 6 button lays its content out by.
         *
         * @param {number} handle
         */
        sizeOf: handle=>{
            const list = listOf(handle);
            return list ? { cx: list.cx, cy: list.cy } : null;
        },
        /**
         * One image as an icon is made of: its colour bits as a 32-bit
         * device-dependent bitmap's, rows top first, and its mask's, each row
         * padded to a WORD -- black where the mask is set, as an icon's XOR
         * plane is. A list without a mask is opaque throughout. Null for no
         * list, no such image, no gdi32, or no guest memory to read through.
         *
         * The two planes lie in one block, the mask's first, handed over: the
         * icon is made from them where they lie, then `release` gives it back.
         *
         * @param {number} handle @param {number} index @param {Scratch} scratch
         * @returns {{ cx: number, cy: number, and: number, xor: number,
         *     release: () => void } | null}
         */
        iconPlanes: (handle, index, scratch)=>{
            const list = listOf(handle);
            if (!list || !host.gdi32 || list.image === 0 || (index | 0) < 0
                || (index | 0) >= list.count)
            {
                return null;
            }
            const { cx, cy } = list;
            const colourSize = cx * 4 * cy;
            const maskSize = ((cx + 15) >>> 4) * 2 * cy;
            const block = scratch.allocate(maskSize + colourSize);
            if (block === 0)
            {
                return null;
            }
            /** @param {number} source @param {number} depth @param {number} size @param {number} at */
            const planeOf = (source, depth, size, at)=>{
                const bitmap = gdi('CreateBitmap', cx, cy, 1, depth, 0);
                withDCs([bitmap, source], (target, from)=>gdi('BitBlt', target, 0, 0, cx, cy,
                    from, (index | 0) * cx, 0, SRCCOPY));
                gdi('GetBitmapBits', bitmap, size, at);
                gdi('DeleteObject', bitmap);
            };
            try
            {
                if (list.mask !== 0)
                {
                    planeOf(list.mask, 1, maskSize, block);
                }
                else
                {
                    guest.fill(block, 0, maskSize);
                }
                planeOf(list.image, 32, colourSize, block + maskSize);
            }
            catch (e){
                scratch.release(block);
                throw e;
            }
            return { cx, cy, and: block, xor: block + maskSize,
                release: ()=>scratch.release(block) };
        },
        /**
         * A list as ImageList_Write records it: the fields of its header,
         * and its image and mask as DIBs of `columns` images a row, the image
         * at the depth the list was made with. Null for no list, or no guest
         * memory to read its bitmaps through.
         *
         * @param {number} handle @param {number} columns @param {Scratch} scratch
         * @returns {{ fields: ListFields, image: Dib, mask: Dib | null } | null}
         */
        save: (handle, columns, scratch)=>{
            const list = listOf(handle);
            if (!list)
            {
                return null;
            }
            const declared = list.flags & ILC_COLORMASK;
            const image = saveDib(list, list.image, DIB_DEPTHS.has(declared) ? declared : 32,
                columns, scratch);
            const mask = (list.flags & ILC_MASK) !== 0
                ? saveDib(list, list.mask, 1, columns, scratch)
                : null;
            if (!image || ((list.flags & ILC_MASK) !== 0 && !mask))
            {
                return null;
            }
            const { cx, cy, flags, count, max, grow, background, overlays } = list;
            const saved = overlays.slice(0, SAVED_OVERLAYS);
            return { fields: { cx, cy, flags, count, max, grow, background, overlays: saved },
                image, mask };
        },
        /**
         * A list made again from what `save` recorded, with the room its
         * header says it had; zero when it cannot be made.
         *
         * @param {ListFields} fields @param {Dib} image @param {Dib | null} mask
         * @returns {number} its handle
         */
        restore: (fields, image, mask)=>{
            if (fields.cx <= 0 || fields.cy <= 0)
            {
                return 0;
            }
            const handle = makeList(fields.cx, fields.cy, fields.flags, fields.count, fields.grow,
                Math.max(fields.max, fields.count + 1));
            const list = listOf(handle);
            if (!list)
            {
                return 0;
            }
            Object.assign(list, { count: fields.count, background: fields.background >>> 0,
                overlays: [...NO_OVERLAYS].map((none, at)=>fields.overlays[at] ?? none) });
            if (!restoreDib(list, list.image, image)
                || (mask !== null && !restoreDib(list, list.mask, mask)))
            {
                functions.ImageList_Destroy.handler([handle]);
                return 0;
            }
            return handle;
        },
        /** @param {number} handle @returns {{ cx: number, cy: number } | null} */
        size: handle=>{
            const list = listOf(handle);
            return list ? { cx: list.cx, cy: list.cy } : null;
        },
        /**
         * @param {number} handle @param {number} index @param {number} hdc
         * @param {number} x @param {number} y
         */
        draw: (handle, index, hdc, x, y)=>drawImage({
            handle, index, hdc, x, y, style: ILD_TRANSPARENT,
        }),
    };
}
