/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A video renderer's picture on a window: GDI's StretchDIBits from the sample the renderer holds,
 * as Windows' own draws without an overlay. A frame asks for nothing to be made: what it is drawn
 * with is the connection's.
 */

import { userLayouts } from '../user32/structs.js';
import { VIDEOINFOHEADER as V } from '../common/media-type.js';
import { BITMAPINFOHEADER as B } from '../gdi32/structs.js';
import { ByteRange } from '../../../system/byte-range.js';
import { side } from './video.js';
import { yuvOf } from './yuv.js';

const SRCCOPY = 0x00cc0020;
const COLORONCOLOR = 3;

/** @typedef {import('./filter.js').FilterHost} FilterHost */
/** @typedef {import('./video.js').Video} Video */
/** What one connection draws with: the bitmap's header in the program's memory, the bitmap a film
 * of colour differences is made, its bytes and where in the run's memory it lies, and the
 * arguments of its calls.
 * @typedef {{ info: number, bitmap: number, bytes: number, place: number, draw: number[],
 *     dc: number[], mode: number[] }} Canvas */

/** @returns {Canvas} */
export const canvas = ()=>({ info: 0, bitmap: 0, bytes: 0, place: 0,
    draw: new Array(13).fill(0), dc: [0, 0], mode: [0, 0] });

/** A span of the program's copied whole into the run's memory while it is used.
 * @param {import('../common/guest.js').Guest} guest @param {number} address
 * @param {number} length @param {(at: number) => void} use */
function withRunBytes(guest, address, length, use){
    const block = new ByteRange(guest.run);
    try
    {
        block.reserve(length);
        guest.snapshot(address, length, block.bytes);
        use(block.bytes.byteOffset);
    }
    finally
    {
        block.dispose();
    }
}

/** @param {FilterHost} host */
export function createPainter(host){
    const { guest } = host;

    /** @param {Canvas} own */
    const disconnect = own=>{
        own.info !== 0 && host.free(own.info);
        own.info = 0;
        if (own.bitmap !== 0)
        {
            own.place > 0 && host.pinned?.free(own.bitmap, own.bytes);
            host.free(own.bitmap);
            own.bitmap = own.place = 0;
        }
    };

    /** What a film is drawn with. @param {Canvas} own @param {Video} video
     * @returns {boolean} false where there is no memory for it */
    const connect = (own, video)=>{
        disconnect(own);
        const { header, width, height } = video;
        if (!header || !host.windows)
        {
            return true;
        }
        const yuv = video.yuv !== null;
        own.info = host.allocate(yuv ? B.SIZE : header.length - V.bmiHeader);
        if (own.info === 0)
        {
            return false;
        }
        if (!yuv)
        {
            for (let at = V.bmiHeader; at < header.length; at++)
            {
                guest.set8(own.info + at - V.bmiHeader, header[at]);
            }
            return true;
        }
        guest.fill(own.info, 0, B.SIZE);
        guest.set32(own.info + B.biSize, B.SIZE);
        guest.set32(own.info + B.biWidth, width);
        guest.set32(own.info + B.biHeight, -height);
        guest.set16(own.info + B.biPlanes, 1);
        guest.set16(own.info + B.biBitCount, 32);
        own.bytes = width * height * 4;
        own.bitmap = host.allocate(own.bytes);
        own.place = own.bitmap === 0 ? 0 : host.pinned?.place(own.bitmap, own.bytes) ?? -1;
        return own.place > 0;
    };

    /** The frame as a bitmap, where it is colour differences. @param {Canvas} own
     * @param {Video} video */
    const convert = (own, video)=>{
        const { frame, bytes, width, height } = video;
        const kind = /** @type {number} */ (video.yuv);
        const converter = yuvOf(/** @type {import('@bottlify/cellar').MemoryHandle} */ (guest.run));
        const from = host.pinned?.place(frame, bytes) ?? -1;
        if (from > 0)
        {
            converter(kind, from, own.place, width, height);
            host.pinned?.free(frame, bytes);
            return;
        }
        // In frames that do not lie together: joined in the run's memory for the one picture.
        withRunBytes(guest, frame, bytes, at=>converter(kind, at, own.place, width, height));
    };

    /**
     * The frame a renderer holds, drawn by a device context.
     *
     * @param {Canvas} own @param {Video} video @param {number} hdc
     */
    const drawOn = async(own, video, hdc)=>{
        const gdi = host.windows?.()?.gdi;
        const { rgb, frame, source, destination } = video;
        if (!gdi || !frame || own.info === 0)
        {
            return;
        }
        video.yuv !== null && convert(own, video);
        const { draw, mode } = own;
        const top = side(video, source, 1);
        const height = side(video, source, 3);
        draw[0] = hdc;
        for (let i = 0; i < 4; i++)
        {
            draw[1 + i] = side(video, destination, i);
            draw[5 + i] = side(video, source, i);
        }
        // GDI counts rows from the picture's last, but those of a picture from its top copied at
        // its size.
        const copied = draw[3] === draw[7] && draw[4] === draw[8];
        draw[6] = copied && (!rgb || rgb.topDown) ? top : video.height - top - height;
        draw[9] = own.bitmap || frame;
        draw[10] = own.info;
        draw[11] = 0;
        draw[12] = SRCCOPY;
        // By the default mode a picture made smaller has the rows left out mixed into the rest.
        mode[0] = hdc;
        mode[1] = COLORONCOLOR;
        await gdi('SetStretchBltMode', mode);
        await gdi('StretchDIBits', draw);
    };

    /** And on a window. @param {Canvas} own @param {Video} video @param {number} hwnd */
    const draw = async(own, video, hwnd)=>{
        const user = host.windows?.()?.user;
        if (!user || hwnd === 0 || own.info === 0)
        {
            return;
        }
        const { dc } = own;
        dc[0] = hwnd;
        const hdc = await user('GetDC', dc);
        if (hdc !== 0)
        {
            await drawOn(own, video, hdc);
            dc[0] = hwnd;
            dc[1] = hdc;
            await user('ReleaseDC', dc);
        }
    };

    /** A window's own WM_PAINT. @param {Canvas} own @param {Video} video @param {number} hwnd */
    const repaint = async(own, video, hwnd)=>{
        const user = host.windows?.()?.user;
        const paint = host.allocate(userLayouts(guest.pointerSize).PAINTSTRUCT.SIZE);
        if (!user || paint === 0)
        {
            return;
        }
        try
        {
            const hdc = await user('BeginPaint', [hwnd, paint]);
            hdc !== 0 && await drawOn(own, video, hdc);
            await user('EndPaint', [hwnd, paint]);
        }
        finally
        {
            host.free(paint);
        }
    };

    return { connect, disconnect, draw, drawOn, repaint };
}
