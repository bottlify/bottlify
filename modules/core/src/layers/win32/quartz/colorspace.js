/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { stageRecords } from '../../../system/records.js';
import { verifyGuestRange } from '../../../system/port.js';
/**
 * A Color Space Converter joins two RGB pins of different depths.
 * The sign of each height determines which end holds the first row.
 */

import { FORMAT_VIDEO_INFO, MEDIATYPE_VIDEO, mediaType, serialReceiver } from './filter.js';
import { VIDEOINFOHEADER } from '../common/media-type.js';
import { BITMAPINFOHEADER } from '../gdi32/structs.js';

const S_OK = 0x00000000;
const E_OUTOFMEMORY = 0x8007000e | 0;
const VFW_E_INVALIDMEDIATYPE = 0x80040200 | 0;
const VFW_E_TYPE_NOT_ACCEPTED = 0x8004022a | 0;
const VFW_E_NOT_CONNECTED = 0x80040209 | 0;
const VFW_S_NO_STOP_TIME = 0x00040270;

const CLSID_COLOR_SPACE_CONVERTER = '{1643E180-90F5-11CE-97D5-00AA0055595A}';

export const MEDIASUBTYPE = {
    RGB8: '{E436EB7A-524F-11CE-9F53-0020AF0BA770}',
    RGB565: '{E436EB7B-524F-11CE-9F53-0020AF0BA770}',
    RGB555: '{E436EB7C-524F-11CE-9F53-0020AF0BA770}',
    RGB24: '{E436EB7D-524F-11CE-9F53-0020AF0BA770}',
    RGB32: '{E436EB7E-524F-11CE-9F53-0020AF0BA770}',
    ARGB32: '{773C9AC0-3274-11D0-B724-00AA006C1A01}',
};

/** The kind each RGB subtype is, ARGB32 drawn as 32-bit RGB. */
const KIND_OF_SUBTYPE = /** @type {Record<string, '8' | '555' | '565' | '24' | '32'>} */ ({
    [MEDIASUBTYPE.RGB8]: '8', [MEDIASUBTYPE.RGB555]: '555', [MEDIASUBTYPE.RGB565]: '565',
    [MEDIASUBTYPE.RGB24]: '24', [MEDIASUBTYPE.RGB32]: '32', [MEDIASUBTYPE.ARGB32]: '32',
});
const BITS_OF_KIND = { 8: 8, 555: 16, 565: 16, 24: 24, 32: 32 };

const OUTPUTS = [MEDIASUBTYPE.ARGB32, MEDIASUBTYPE.RGB32, MEDIASUBTYPE.RGB24,
    MEDIASUBTYPE.RGB565, MEDIASUBTYPE.RGB555, MEDIASUBTYPE.RGB8];
const MASKS_555 = [0x7c00, 0x03e0, 0x001f];
const BI_RGB = 0;
const BI_BITFIELDS = 3;
/** VIDEOINFOHEADER's BITMAPINFOHEADER, at its end, and the fields read and written of it. */
const BITMAP_AT = VIDEOINFOHEADER.bmiHeader;
const BITMAP_BYTES = BITMAPINFOHEADER.SIZE;
const B = BITMAPINFOHEADER;
/** The 565 masks a BI_BITFIELDS 16-bit frame carries after its header. */
export const MASKS_565 = [0xf800, 0x07e0, 0x001f];

/** IMediaSample's slots the converter reads. */
const SAMPLE = { GetPointer: 3, GetTime: 5, IsSyncPoint: 7, GetActualDataLength: 11,
    IsDiscontinuity: 15, GetMediaTime: 17 };

/** @param {import('./filter.js').MediaType} type */
const viewOf = type=>type.generate?.view
    ?? new DataView(type.format.buffer, type.format.byteOffset, type.format.length);

/** @param {import('./filter.js').MediaType} type */
const sizeOf = type=>type.generate?.bytes ?? type.format.length;

/**
 * The layout of one RGB frame, read off its media type; null for a type the
 * converter does not take.
 *
 * @typedef {Object} Layout
 * @property {number} width
 * @property {number} height     Rows, whatever their order.
 * @property {boolean} topDown
 * @property {'8' | '555' | '565' | '24' | '32'} kind
 * @property {number} stride
 * @property {Pick<DataView, 'getUint32'> | null} palette  The header containing the RGBQUADs.
 * @property {number} entries
 * @property {number} [table]  Candidate indices for each cell of a custom output palette.
 * @property {(address: number) => number} [read]
 *
 * @param {import('./filter.js').MediaType} type
 * @param {boolean} bitmap  A renderer reads the DIB as described by its header.
 * @returns {Layout | null}
 */
export function rgbLayout(type, bitmap){
    if (type.major !== MEDIATYPE_VIDEO || type.formatType !== FORMAT_VIDEO_INFO
        || sizeOf(type) < BITMAP_AT + BITMAP_BYTES)
    {
        return null;
    }
    const view = viewOf(type);
    const width = view.getInt32(BITMAP_AT + B.biWidth, true);
    const signed = view.getInt32(BITMAP_AT + B.biHeight, true);
    const depth = view.getUint16(BITMAP_AT + B.biBitCount, true);
    const compression = view.getUint32(BITMAP_AT + B.biCompression, true);
    if (width <= 0 || signed === 0)
    {
        return null;
    }
    // The subtype supplies the depth when the sender leaves it unset.
    /** @type {Layout['kind'] | null} */
    let kind = KIND_OF_SUBTYPE[type.sub.toUpperCase()] ?? null;
    if (bitmap && kind && depth && depth !== BITS_OF_KIND[kind])
    {
        kind = depth === 8 ? '8' : depth === 24 ? '24' : depth === 32 ? '32'
            : depth === 16 ? compression === BI_BITFIELDS ? '565' : '555' : null;
    }
    if (kind === null || (depth && depth !== BITS_OF_KIND[kind])
        || (compression !== BI_RGB
            && !(compression === BI_BITFIELDS && kind !== '8' && kind !== '24')))
    {
        return null;
    }
    const bits = BITS_OF_KIND[kind];
    if (width > Math.floor((0xffffffff - 31) / bits))
    {
        return null;
    }
    const used = view.getUint32(BITMAP_AT + B.biClrUsed, true) || 256;
    const room = Math.floor((sizeOf(type) - BITMAP_AT - BITMAP_BYTES) / 4);
    return { width, height: Math.abs(signed), topDown: signed < 0, kind,
        stride: (width * bits + 31 >>> 5) * 4, palette: kind === '8' ? view : null,
        entries: kind === '8' ? Math.min(used, 256, room) : 0 };
}

/** @param {import('./filter.js').MediaType} type */
export const layoutOf = type=>rgbLayout(type, false);

/**
 * Converts one frame between two layouts of the same size.
 *
 * @param {Uint8Array} source @param {Layout} from @param {Layout} to
 * @returns {Uint8Array}
 */
export function convertFrame(source, from, to){
    const out = new Uint8Array(to.stride * to.height);
    const rows = Math.min(from.height, to.height);
    const width = Math.min(from.width, to.width);
    const turned = from.topDown !== to.topDown;
    for (let row = 0; row < rows; row++)
    {
        const at = row * from.stride;
        const into = (turned ? to.height - 1 - row : row) * to.stride;
        convertPixels(source, at, from, out, into, to, width);
    }
    return out;
}

/**
 * A null source represents one split pixel followed by zero extension.
 * @param {Uint8Array | null} source @param {number} at @param {Layout} from
 * @param {Uint8Array} out @param {number} into @param {Layout} to
 * @param {number} width @param {number} [partial]
 */
function convertPixels(source, at, from, out, into, to, width, partial = 0){
    const input = BITS_OF_KIND[from.kind] / 8;
    const output = BITS_OF_KIND[to.kind] / 8;
    // RGB24 and RGB32 already have the same channel order. The high
    // byte of a 32-bit output is reserved, even on a 32-bit input.
    if (source && input >= 3 && output >= 3)
    {
        for (let x = 0; x < width; x++, at += input, into += output)
        {
            out[into] = source[at];
            out[into + 1] = source[at + 1];
            out[into + 2] = source[at + 2];
            if (output === 4)
            {
                out[into + 3] = 0;
            }
        }
        return;
    }
    for (let x = 0; x < width; x++, at += input, into += output)
    {
        let value = x === 0 ? partial : 0;
        if (source)
        {
            value = source[at] | 0;
            if (input >= 2)
            {
                value |= source[at + 1] << 8;
            }
            if (input >= 3)
            {
                value |= source[at + 2] << 16;
            }
        }
        const result = converted(value, from, to);
        out[into] = result;
        if (output >= 2)
        {
            out[into + 1] = result >>> 8;
        }
        if (output >= 3)
        {
            out[into + 2] = result >>> 16;
        }
        if (output === 4)
        {
            out[into + 3] = 0;
        }
    }
}

const SYSTEM_COLORS = [0, 0x800000, 0x008000, 0x808000, 0x000080, 0x800080, 0x008080,
    0xc0c0c0, 0xc0dcc0, 0xa6caf0];
const LEVELS = [1, 51, 102, 153, 204, 254];
const COLORS = SYSTEM_COLORS.length + LEVELS.length ** 3;

/** The converter's color cube leaves pure black and white to the system. @param {number} index */
function defaultColor(index){
    const slot = index - SYSTEM_COLORS.length;
    return slot < 0 ? SYSTEM_COLORS[index] : LEVELS[slot % 6] << 16
        | LEVELS[Math.floor(slot / 6) % 6] << 8 | LEVELS[Math.floor(slot / 36)];
}

/** @param {Layout} layout @param {number} index */
export function colorAt(layout, index){
    if (index >= layout.entries)
    {
        return 0;
    }
    return layout.palette
        ? layout.palette.getUint32(BITMAP_AT + BITMAP_BYTES + index * 4, true) & 0xffffff
        : defaultColor(index);
}

/** The first two cube levels are 1 and 51. A tie at 26 goes to the first.
 * @param {number} component */
const level = component=>component <= 26 ? 0 : Math.round(component / 51);

/**
 * A colour can beat the centre's nearest neighbour somewhere in a cell
 * only if it can do so at its most favourable corner. The difference of
 * squared distances is linear along each axis.
 * @param {number} a @param {number} b @param {number} low
 */
const closest = (a, b, low)=>(a - b) * (a + b - 2 * (a > b ? low + 15 : low));

/**
 * Index the negotiated palette by the top four bits of each component.
 * The table holds indices in palette order so ties still go to the first.
 * @param {import('./filter.js').FilterHost} host @param {Layout} layout
 */
function indexPalette(host, layout){
    if (!layout.palette)
    {
        return S_OK;
    }
    const count = layout.entries;
    if (count === COLORS)
    {
        let i = 0;
        while (i < count && colorAt(layout, i) === defaultColor(i))
        {
            i++;
        }
        if (i === count)
        {
            layout.palette = null;
            return S_OK;
        }
    }
    const table = host.allocate(4096 * 32);
    if (!table)
    {
        return E_OUTOFMEMORY;
    }
    const { guest } = host;
    try
    {
        for (let cell = 0; cell < 4096; cell++)
        {
            const red = cell >> 8 << 4;
            const green = (cell >> 4 & 15) << 4;
            const blue = (cell & 15) << 4;
            const centre = (red + 8) << 16 | (green + 8) << 8 | (blue + 8);
            const best = colorAt(layout, nearestIndex(layout, centre));
            const at = table + cell * 32;
            let used = 0;
            for (let i = 0; i < count; i++)
            {
                const c = colorAt(layout, i);
                if (closest(c >>> 16, best >>> 16, red)
                    + closest(c >>> 8 & 255, best >>> 8 & 255, green)
                    + closest(c & 255, best & 255, blue) <= 0)
                {
                    if (used === 31)
                    {
                        // A crowded cell falls back to the whole palette.
                        used = 0;
                        break;
                    }
                    guest.set8(at + ++used, i);
                }
            }
            guest.set8(at, used);
        }
        layout.table = table;
        layout.read = guest.u32;
        return S_OK;
    }
    finally
    {
        if (!layout.table)
        {
            host.free(table);
        }
    }
}

/** @param {Layout} layout @param {number} rgb */
function nearestIndex(layout, rgb){
    const red = rgb >>> 16;
    const green = rgb >>> 8 & 255;
    const blue = rgb & 255;
    let best = 0;
    let least = Infinity;
    if (!layout.palette)
    {
        const r = level(red);
        const g = level(green);
        const b = level(blue);
        best = SYSTEM_COLORS.length + r + 6 * g + 36 * b;
        const dr = red - LEVELS[r];
        const dg = green - LEVELS[g];
        const db = blue - LEVELS[b];
        least = dr * dr + dg * dg + db * db;
        // Every cube component is within 25. Only the nearest 0/128 corner
        // or, in the high corner, the three light colours can beat the cube.
        const corner = (red >> 6 ? 1 : 0) | (green >> 6 ? 2 : 0) | (blue >> 6 ? 4 : 0);
        const last = corner === 7 ? SYSTEM_COLORS.length - 1 : corner;
        for (let i = last; i >= corner; i--)
        {
            const color = SYSTEM_COLORS[i];
            const x = red - (color >>> 16);
            const y = green - (color >>> 8 & 255);
            const z = blue - (color & 255);
            const distance = x * x + y * y + z * z;
            if (distance <= least)
            {
                least = distance;
                best = i;
            }
        }
        return best;
    }
    const read = layout.read;
    const cell = (red >> 4) << 8 | (green >> 4) << 4 | (blue >> 4);
    const at = (layout.table ?? 0) + cell * 32;
    let word = read ? read(at) : 0;
    const indexed = word & 255;
    const count = indexed || layout.entries;
    for (let n = 0; n < count; n++)
    {
        let index = n;
        if (indexed && read)
        {
            // The first word holds the count and up to three palette indices.
            word = (n & 3) === 3 ? read(at + n + 1) : word >>> 8;
            index = word & 255;
        }
        const color = colorAt(layout, index);
        const r = (color >>> 16) - red;
        const g = (color >>> 8 & 255) - green;
        const b = (color & 255) - blue;
        const distance = r * r + g * g + b * b;
        if (distance < least)
        {
            least = distance;
            best = index;
            if (least === 0)
            {
                break;
            }
        }
    }
    return best;
}

/**
 * Convert a little-endian pixel. An incomplete input pixel has zeroes
 * above the last supplied byte, including index zero in palettised video.
 * @param {number} value @param {Layout} from @param {Layout} to
 */
function converted(value, from, to){
    let rgb = value & 0xffffff;
    if (from.kind === '8')
    {
        rgb = colorAt(from, value);
    }
    else if (from.kind === '555' || from.kind === '565')
    {
        const six = from.kind === '565';
        const red = value >>> (six ? 11 : 10) & 31;
        const green = value >>> 5 & (six ? 63 : 31);
        const blue = value & 31;
        const g = six ? green << 2 | green >>> 4 : green << 3 | green >>> 2;
        rgb = (red << 3 | red >>> 2) << 16 | g << 8 | (blue << 3 | blue >>> 2);
    }
    if (to.kind === '555' || to.kind === '565')
    {
        const six = to.kind === '565';
        return rgb >>> 19 << (six ? 11 : 10)
            | (rgb >>> (six ? 10 : 11) & (six ? 63 : 31)) << 5 | (rgb & 255) >>> 3;
    }
    return to.kind === '8' ? nearestIndex(to, rgb) : rgb;
}

/**
 * Convert disjoint samples in run-backed bands. Equal layouts can be edited
 * in place. Other overlaps must preserve unread rows before publication.
 *
 * @param {Pick<import('./filter.js').FilterHost, 'guest' | 'allocate' | 'free'>} host
 * @param {number} data @param {number} length @param {number} buffer
 * @param {Layout} from @param {Layout} to
 */
export function writeConverted(host, data, length, buffer, from, to){
    const { guest } = host;
    const size = to.stride * to.height;
    const available = Math.max(0, Math.min(length, from.stride * from.height));
    const overlap = available > 0 && data < buffer + size && buffer < data + available;
    const inPlace = data === buffer && from.topDown === to.topDown
        && from.height === to.height && from.stride === to.stride
        && BITS_OF_KIND[from.kind] === BITS_OF_KIND[to.kind];
    const input = BITS_OF_KIND[from.kind] / 8;
    const output = BITS_OF_KIND[to.kind] / 8;
    const width = Math.min(from.width, to.width);
    verifyGuestRange(guest, buffer, size, 'write');
    if (inPlace)
    {
        for (let y = 0; y < to.height; y++)
        {
            const start = y * from.stride;
            const row = buffer + y * to.stride;
            for (let x = 0; x < width; x++)
            {
                const offset = start + x * input;
                const src = data + offset;
                let value = 0;
                if (offset + input <= available)
                {
                    value = input === 4 ? guest.u32(src) : input === 3
                        ? guest.u16(src) | guest.u8(src + 2) << 16
                        : input === 2 ? guest.u16(src) : guest.u8(src);
                }
                else
                {
                    for (let i = 0; offset + i < available; i++)
                    {
                        value |= guest.u8(src + i) << (8 * i);
                    }
                }
                const result = converted(value, from, to);
                const dest = row + x * output;
                if (output === 4)
                {
                    guest.set32(dest, result);
                }
                else if (output === 1)
                {
                    guest.set8(dest, result);
                }
                else
                {
                    guest.set16(dest, result & 0xffff);
                    if (output === 3)
                    {
                        guest.set8(dest + 2, result >>> 16);
                    }
                }
            }
            const used = width * output;
            if (used < to.stride)
            {
                guest.fill(row + used, 0, to.stride - used);
            }
        }
        return S_OK;
    }
    const saved = overlap ? host.allocate(available) : 0;
    if (overlap && !saved)
    {
        return 0x8007000e | 0;
    }
    let into = 0;
    let kept = 0;
    let partial = 0;

    /** @param {Uint8Array} out @param {number} offset @param {Uint8Array} bytes */
    const take = (out, offset, bytes)=>{
        let at = 0;
        if (kept)
        {
            while (kept < input && at < bytes.length)
            {
                partial |= bytes[at++] << (8 * kept++);
            }
            if (kept < input)
            {
                return out;
            }
            convertPixels(null, 0, from, out, into, to, 1, partial);
            partial = 0;
            into += output;
            kept = 0;
        }
        const count = Math.floor((bytes.length - at) / input);
        convertPixels(bytes, at, from, out, into, to, count);
        at += count * input;
        into += count * output;
        while (at < bytes.length)
        {
            partial |= bytes[at++] << (8 * kept++);
        }
        return out;
    };
    try
    {
        if (saved)
        {
            guest.copy(saved, data, available);
        }
        stageRecords(guest, buffer, size, (out, offset)=>{
            out.fill(0);
            for (let row = 0; row < out.length; row += to.stride)
            {
                const y = (offset + row) / to.stride;
                // The picture's row, from its top: of two heights the tops are one.
                const picture = to.topDown ? y : to.height - 1 - y;
                const line = from.topDown ? picture : from.height - 1 - picture;
                if (picture >= from.height)
                {
                    continue;
                }
                const at = line * from.stride;
                const count = Math.max(0, Math.min(width * input, available - at));
                into = row;
                kept = 0;
                partial = 0;
                if (count)
                {
                    guest.foldBytes((saved || data) + at, count, take, out);
                }
                // A short sample was zero-extended by the converter, including
                // palette index zero for indexed input.
                if (count < width * input)
                {
                    const missing = width - Math.floor(count / input);
                    convertPixels(null, 0, from, out, into, to, missing, partial);
                }
            }
        }, to.stride);
        return S_OK;
    }
    finally
    {
        if (saved)
        {
            host.free(saved);
        }
    }
}

/**
 * A proposal keeps the input rectangles, orientation and frame time.
 * The caller owns the format block and its masks or palette.
 * @param {import('../common/guest.js').Guest} guest @param {Layout} size
 * @param {string} sub @param {import('./filter.js').MediaType} like
 */
export function rgbType(guest, size, sub, like){
    const kind = KIND_OF_SUBTYPE[sub];
    const bits = BITS_OF_KIND[kind];
    const masks = kind === '565' ? MASKS_565 : kind === '555' ? MASKS_555 : null;
    const stride = (size.width * bits + 31 >>> 5) * 4;
    const sampleSize = stride * size.height;
    const extra = masks ? 12 : bits === 8 ? 1024 : 0;
    const bytes = Math.max(sizeOf(like), VIDEOINFOHEADER.SIZE + extra);
    const source = viewOf(like);
    return mediaType({
        major: MEDIATYPE_VIDEO, sub, sampleSize, formatType: FORMAT_VIDEO_INFO,
        generate: { bytes, write: block=>{
            guest.fill(block, 0, bytes);
            for (let i = 0; i < VIDEOINFOHEADER.SIZE; i += 4)
            {
                guest.set32(block + i, source.getUint32(i, true));
            }
            const at = block + BITMAP_AT;
            guest.set16(at + B.biBitCount, bits);
            guest.set32(at + B.biCompression, masks ? BI_BITFIELDS : BI_RGB);
            guest.set32(at + B.biSizeImage, sampleSize);
            guest.set32(at + B.biClrUsed, bits === 8 ? COLORS : 0);
            guest.set32(at + B.biClrImportant, bits === 8 ? COLORS : 0);
            const table = at + BITMAP_BYTES;
            if (masks)
            {
                for (let i = 0; i < masks.length; i++)
                {
                    guest.set32(table + i * 4, masks[i]);
                }
            }
            if (bits === 8)
            {
                for (let i = 0; i < COLORS; i++)
                {
                    guest.set32(table + i * 4, defaultColor(i));
                }
            }
        } },
    });
}

/**
 * A proposal has no format block until the receiving pin asks for it.
 * @param {import('./filter.js').MediaType} type @param {Layout | null} from
 * @returns {Layout | null}
 */
function outputLayout(type, from){
    if (!type.generate || type.generate.view || !from)
    {
        const layout = layoutOf(type);
        return layout?.kind === '8' && !layout.entries ? null : layout;
    }
    const kind = KIND_OF_SUBTYPE[type.sub];
    return { width: from.width, height: from.height, topDown: from.topDown, kind,
        stride: type.sampleSize / from.height, palette: null, entries: kind === '8' ? COLORS : 0 };
}

/**
 * The converter's class over the filter base, by CLSID.
 *
 * @param {ReturnType<typeof import('./filter.js').createFilterBase>} base
 * @param {import('./filter.js').FilterHost} host
 * @param {ReturnType<typeof import('./passthru.js').createPassThru>} passThru
 * @returns {Map<string, () => import('../ole32/objects.js').ComClassDefinition>}
 * @param {(pointer: number) => any} [objectAt]
 */
export function createColorSpaceConverter(base, host, passThru, objectAt){
    const { guest } = host;
    /**
     * @typedef {Object} ConverterState
     * @property {import('./filter.js').MediaType | null} source
     * @property {Layout | null} from
     * @property {Layout | null} to
     */

    /** @param {import('./filter.js').Filter} filter @returns {ConverterState} */
    const stateOf = filter=>filter.state2;

    /** @param {import('./filter.js').Filter} filter */
    const outputOf = filter=>filter.pins.find(pin=>pin.spec.direction === 'output');
    /** @param {import('./filter.js').Filter} filter */
    const inputOf = filter=>filter.pins.find(pin=>pin.spec.direction === 'input');

    /** @param {import('./filter.js').Filter} filter */
    const offers = filter=>{
        const { source, from } = stateOf(filter);
        return source && from ? OUTPUTS.map(sub=>rgbType(guest, from, sub, source)) : [];
    };

    /** @param {import('./filter.js').Filter} filter @param {import('./filter.js').MediaType} type */
    const setInput = (filter, type)=>{
        const layout = layoutOf(type);
        if (!layout)
        {
            return VFW_E_TYPE_NOT_ACCEPTED;
        }
        const view = viewOf(type);
        const colors = view.getUint32(BITMAP_AT + B.biClrUsed, true);
        const compression = view.getUint32(BITMAP_AT + B.biCompression, true);
        const masked = compression === BI_BITFIELDS;
        const bits = view.getUint16(BITMAP_AT + B.biBitCount, true);
        const needed = VIDEOINFOHEADER.SIZE + (masked ? 12 : 0) + colors * 4;
        if (sizeOf(type) < needed || (masked && !bits))
        {
            return VFW_E_INVALIDMEDIATYPE;
        }
        Object.assign(stateOf(filter), { source: type, from: layout });
        return S_OK;
    };

    /** @param {import('./filter.js').Filter} filter */
    const clearOutput = filter=>{
        const state = stateOf(filter);
        if (state.to?.table)
        {
            host.free(state.to.table);
        }
        state.to = null;
    };

    /** @param {import('./filter.js').Filter} filter */
    const outputType = filter=>{
        const state = stateOf(filter);
        /** @param {import('./filter.js').MediaType} type */
        return type=>{
            const layout = outputLayout(type, state.from);
            if (!layout)
            {
                return VFW_E_TYPE_NOT_ACCEPTED;
            }
            const result = indexPalette(host, layout);
            if (result !== S_OK)
            {
                return result;
            }
            clearOutput(filter);
            state.to = layout;
            return S_OK;
        };
    };

    /**
     * The upstream writer can ask for its buffer before Receive. Reserve the
     * destination now so that changes of format precede the write.
     * @param {import('./filter.js').Pin} input
     * @returns {import('./allocator.js').Partner}
     */
    const partner = input=>{
        const retype = outputType(input.filter);
        return {
            acquire: async(buffer, flags)=>{
                const output = outputOf(input.filter);
                if (!output?.allocator)
                {
                    return S_OK;
                }
                const scratch = host.allocate(guest.pointerSize);
                if (!scratch)
                {
                    return E_OUTOFMEMORY;
                }
                try
                {
                    const answer = await base.acquire(output, scratch, flags, base.call, retype);
                    if (answer === S_OK)
                    {
                        buffer.reserved = guest.ptr(scratch);
                    }
                    return answer;
                }
                finally
                {
                    host.free(scratch);
                }
            },
            release: base.release,
        };
    };

    /** @param {import('./filter.js').Filter} filter */
    const receiver = filter=>{
        const state = stateOf(filter);
        const retype = outputType(filter);
        /** @param {import('./filter.js').MediaType} type */
        const changeInput = type=>setInput(filter, type);
        const pointer = [0];
        const times = [0, 0];
        const media = { start: 0, stop: 0 };
        let data = 0;
        let length = 0;
        /** @type {import('./filter.js').Outgoing} */
        const outgoing = {
            write: address=>state.from && state.to
                ? writeConverted(host, data, length, address, state.from, state.to)
                : VFW_E_NOT_CONNECTED,
            retype: type=>{
                const answer = retype(type);
                if (answer === S_OK && state.to)
                {
                    outgoing.length = state.to.stride * state.to.height;
                }
                return answer;
            },
        };
        return serialReceiver(async sample=>{
            const out = outputOf(filter);
            const input = inputOf(filter);
            if (!out?.peer || !input || !state.from || !state.to)
            {
                return VFW_E_NOT_CONNECTED;
            }
            const scratch = host.allocate(16);
            if (!scratch)
            {
                return E_OUTOFMEMORY;
            }
            try
            {
                pointer[0] = scratch;
                const changed = await base.checkType(input, sample, pointer, base.call,
                    changeInput);
                if (changed !== S_OK)
                {
                    return changed;
                }
                const borrowed = objectAt?.(sample)?.state;
                outgoing.inputBuffer = borrowed?.pool
                    && borrowed.pool === objectAt?.(input.allocator)?.state
                    ? borrowed.buffer : undefined;
                const got = await base.call(sample, SAMPLE.GetPointer, pointer);
                if (got !== S_OK)
                {
                    return got;
                }
                data = guest.ptr(scratch);
                length = await base.call(sample, SAMPLE.GetActualDataLength) | 0;
                times[0] = scratch;
                times[1] = scratch + 8;
                const timed = await base.call(sample, SAMPLE.GetTime, times);
                const valid = timed === S_OK || timed === VFW_S_NO_STOP_TIME;
                outgoing.start = valid ? Number(guest.i64(scratch)) : undefined;
                outgoing.stop = valid ? Number(guest.i64(scratch + 8)) : undefined;
                const result = await base.call(sample, SAMPLE.GetMediaTime, times);
                if (result === S_OK)
                {
                    media.start = Number(guest.i64(scratch));
                    media.stop = Number(guest.i64(scratch + 8));
                }
                outgoing.media = result === S_OK ? media : undefined;
                outgoing.sync = await base.call(sample, SAMPLE.IsSyncPoint) === S_OK;
                outgoing.discontinuity = await base.call(sample, SAMPLE.IsDiscontinuity) === S_OK;
                outgoing.length = state.to.stride * state.to.height;
                return await base.deliver(out, outgoing, true);
            }
            finally
            {
                data = length = times[0] = times[1] = pointer[0] = 0;
                outgoing.inputBuffer = undefined;
                host.free(scratch);
            }
        });
    };

    const define = base.defineFilter({
        clsid: CLSID_COLOR_SPACE_CONVERTER,
        state: ()=>({ source: null, from: null, to: null }),
        destroy: clearOutput,
        pins: filter=>[
            {
                name: 'Input',
                id: 'In',
                direction: 'input',
                partner,
                accepts: (_pin, type)=>layoutOf(type) !== null,
                connected: (pin, type)=>setInput(filter, type),
                disconnected: pin=>{
                    Object.assign(stateOf(pin.filter), { source: null, from: null });
                },
                receive: receiver(filter),
                endOfStream: pin=>{
                    const out = outputOf(pin.filter);
                    return out ? base.deliverEndOfStream(out, true) : S_OK;
                },
                flush: (pin, begin)=>{
                    const out = outputOf(pin.filter);
                    return out ? base.deliverFlush(out, begin, true) : S_OK;
                },
                newSegment: (pin, start, stop, rate)=>{
                    const out = outputOf(pin.filter);
                    return out ? base.deliverNewSegment(out, start, stop, rate, true) : S_OK;
                },
            },
            {
                name: 'XForm Out',
                id: 'Out',
                direction: 'output',
                types: pin=>offers(pin.filter),
                // A kind it can make, of the input's size; nothing before the
                // input is connected.
                accepts: (pin, type)=>{
                    const { from } = stateOf(pin.filter);
                    const layout = outputLayout(type, from);
                    return !!from && !!layout
                        && layout.width === from.width && layout.height === from.height;
                },
                allocator: pin=>({ buffers: 1, size: Math.max(1, pin.type?.sampleSize ?? 1),
                    align: 1, prefix: 0 }),
                interfaces: passThru.seekingFaces(()=>inputOf(filter)?.peer ?? 0,
                    VFW_E_NOT_CONNECTED),
                connected: (pin, type)=>stateOf(pin.filter).from
                    ? outputType(pin.filter)(type) : VFW_E_NOT_CONNECTED,
                disconnected: pin=>clearOutput(pin.filter),
            },
        ],
    });

    return new Map([[CLSID_COLOR_SPACE_CONVERTER, define]]);
}
