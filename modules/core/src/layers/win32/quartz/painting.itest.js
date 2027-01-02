/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** A renderer's picture as it lands on a window, through GDI and its rasterizer as they are. */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { testRun as run } from '../../../system/byte-run.fixture.js';
import { testHold } from '../../cache/testing.fixture.js';
import { createGdiDrawing } from '../../graphics/gdi/drawing.fixture.js';
import { createSurface } from '../../graphics/gdi/surface.js';
import { guestOver } from '../common/guest.fixture.js';
import { VIDEOINFOHEADER as V } from '../common/media-type.js';
import { createGdiFunctions } from '../gdi32/functions.js';
import { BITMAPINFOHEADER as B } from '../gdi32/structs.js';
import { fourcc } from '../mfplat/formats.js';
import { MEDIASUBTYPE } from './colorspace.js';
import { FORMAT_VIDEO_INFO, MEDIATYPE_VIDEO } from './filter.js';
import { canvas, createPainter } from './painting.js';
import { connectVideo, videoControls } from './video.js';

const SIZE = 24;
const ROOM = 1 << 16;

/** A window's pixels and a painter over them. */
function screen(){
    const place = run.place(ROOM);
    const guest = guestOver(new Uint8Array(run.memory.buffer, place, ROOM).fill(0));
    const surface = createSurface({ width: SIZE, height: SIZE });
    let handle = 8;
    const objects = new Map();
    const { table } = createGdiFunctions(/** @type {any} */ ({ hold: testHold, guest,
        handles: { open: (/** @type {string} */ _, /** @type {any} */ object)=>{
            objects.set(handle += 4, object);
            return handle;
        }, close: (/** @type {number} */ h)=>objects.delete(h),
        resolve: (/** @type {number} */ h)=>objects.get(h) },
        surfaces: { allocate: ()=>0, free: ()=>{} },
        screen: { width: SIZE, height: SIZE, bitsPerPixel: 32 },
        graphics: { createDrawing: createGdiDrawing, surfaceFor: ()=>surface } }));
    let next = 0x100;
    const fns = /** @type {Record<string, { handler: (args: number[]) => number }>} */ (
        /** @type {unknown} */ (table));
    const call = (/** @type {string} */ name, /** @type {number[]} */ args)=>
        fns[name].handler(args);
    const painter = createPainter(/** @type {any} */ ({ guest, free: ()=>{},
        allocate: (/** @type {number} */ bytes)=>{
            const at = next;
            next += bytes + 15 & ~15;
            return at;
        },
        pinned: { place: (/** @type {number} */ at)=>place + at, free: ()=>{} },
        windows: ()=>({ user: call, gdi: call }) }));
    return { guest, painter, hdc: call('GetDC', [1]),
        pixel: (/** @type {number} */ x, /** @type {number} */ y)=>surface.read(x, y) & 0xffffff };
}

/** @param {string} sub @param {number} compression @param {number} bits @param {number} height */
function typeOf(sub, compression, bits, height){
    const format = new Uint8Array(V.SIZE);
    const view = new DataView(format.buffer);
    view.setUint32(V.bmiHeader + B.biSize, B.SIZE, true);
    view.setInt32(V.bmiHeader + B.biWidth, 4, true);
    view.setInt32(V.bmiHeader + B.biHeight, height, true);
    view.setUint16(V.bmiHeader + B.biPlanes, 1, true);
    view.setUint16(V.bmiHeader + B.biBitCount, bits, true);
    view.setUint32(V.bmiHeader + B.biCompression, compression, true);
    return /** @type {any} */ ({ major: MEDIATYPE_VIDEO, sub, formatType: FORMAT_VIDEO_INFO,
        format });
}

/** Four rows, each of one grey, and the last pixel of each pair of columns another. */
const shade = (/** @type {number} */ x, /** @type {number} */ y)=>40 + y * 48 + (x & 2) * 8;

/** The source's places under one of a stretched line's. @param {number} at @param {number} length
 * @param {number} from @param {number} count */
const covered = (at, length, from, count)=>{
    const first = Math.floor(at * count / length);
    const last = Math.max(first + 1, Math.ceil((at + 1) * count / length));
    return Array.from({ length: last - first }, (_, i)=>from + first + i);
};

test('the part asked for lands where it is asked, the right way up, at its size or stretched',
    async()=>{
        const kinds = /** @type {[string, number, number, number][]} */ ([
            [MEDIASUBTYPE.RGB32, 0, 32, 4], [MEDIASUBTYPE.RGB32, 0, 32, -4],
            [fourcc('YUY2'), 0x32595559, 16, 4]]);
        for (const [sub, compression, bits, height] of kinds)
        {
            const { guest, painter, hdc, pixel } = screen();
            const video = videoControls();
            assert.equal(connectVideo(video, typeOf(sub, compression, bits, height)), 0);
            const own = canvas();
            assert.equal(painter.connect(own, video), true);
            const yuv = bits === 16;
            for (let y = 0; y < 4; y++)
            {
                for (let x = 0; x < 4; x++)
                {
                    const row = !yuv && height > 0 ? 3 - y : y;
                    const value = shade(x, y);
                    yuv ? guest.set16(0x8000 + (row * 4 + x) * 2, 128 << 8
                        | Math.round(16 + value * 219 / 255))
                        : guest.set32(0x8000 + (row * 4 + x) * 4, value * 0x10101);
                }
            }
            video.frame = 0x8000;
            for (const [source, destination] of [[[0, 0, 4, 4], [0, 0, 4, 4]],
                [[0, 0, 4, 4], [2, 3, 12, 16]], [[0, 1, 4, 2], [5, 6, 4, 2]],
                [[2, 0, 2, 1], [1, 2, 8, 6]], [[0, 3, 4, 1], [0, 0, 4, 1]],
                [[0, 2, 2, 2], [3, 1, 6, 8]], [[0, 0, 4, 4], [1, 1, 2, 2]]])
            {
                video.source = source;
                video.destination = destination;
                await painter.drawOn(own, video, hdc);
                const [left, top, width, rows] = destination;
                for (let y = 0; y < rows; y++)
                {
                    for (let x = 0; x < width; x++)
                    {
                        const made = pixel(left + x, top + y);
                        const label = `${sub} ${height}: ${source} to ${destination}, ${x},${y}: ${
                            made.toString(16)}`;
                        // One of those the point covers: GDI takes the first, or the middle one.
                        const wanted = covered(x, width, source[0], source[2]).flatMap(u=>
                            covered(y, rows, source[1], source[3]).map(v=>shade(u, v)));
                        assert.ok(wanted.some(value=>[0, 8, 16].every(shift=>
                            Math.abs((made >> shift & 255) - value) <= 1)), label);
                    }
                }
            }
        }
    });
