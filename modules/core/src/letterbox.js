/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fitting a picture onto a display that is not its shape, or into the window
 * a program placed it in.
 *
 * A cinematic is authored at its own dimensions and they are rarely the
 * display's. Presenting it at those dimensions resizes the surface everything
 * else is drawn on, and a display does not change shape because a film started
 * -- so a film with the screen to itself is scaled to fit, centred, and the
 * margins left black, which is what a video renderer does with a destination
 * rectangle it does not fill. A film whose video window the program placed in
 * one of its own windows goes where it was put instead.
 */

/**
 * @typedef {Object} Picture
 * @property {Uint8Array} bgra   Four bytes a pixel, top row first.
 * @property {number} width
 * @property {number} height
 */

/**
 * @typedef {{ left: number, top: number, right: number, bottom: number }} Rect
 */

/**
 * IVideoWindow as a frame carries it: where the program put the window, in
 * its owner's client coordinates, and whether it shows.
 *
 * @typedef {Object} VideoWindow
 * @property {number} left
 * @property {number} top
 * @property {number} width
 * @property {number} height
 * @property {boolean} visible
 * @property {boolean} [fullScreen]
 */

/**
 * Where a placed film goes on the screen: the video window's whole rectangle,
 * which the picture is scaled over, and the part of it that shows -- null
 * when none does.
 *
 * @typedef {{ target: Rect, visible: Rect | null }} Placement
 */

/**
 * Draws a picture into a screen-sized buffer, scaled to fit and centred.
 *
 * Nearest neighbour rather than anything better: this runs once per film frame
 * on the same thread as the guest, and a cinematic is watched rather than
 * inspected. A filter here would be paid for out of the program's own time.
 *
 * @param {Picture} picture
 * @param {Uint8Array} out   `width * height * 4` bytes, overwritten whole.
 * @param {number} width
 * @param {number} height
 * @param {number} [offset]  start of this writable piece in the whole surface
 */
export function fitFrame(picture, out, width, height, offset = 0){
    out.fill(0);
    if (picture.width <= 0 || picture.height <= 0 || width <= 0 || height <= 0)
    {
        return;
    }
    const scale = Math.min(width / picture.width, height / picture.height);
    const drawnWidth = Math.max(1, Math.min(width, Math.floor(picture.width * scale)));
    const drawnHeight = Math.max(1, Math.min(height, Math.floor(picture.height * scale)));
    const left = (width - drawnWidth) >> 1;
    const top = (height - drawnHeight) >> 1;
    drawPiece(picture, out, width, offset, left, top, left + drawnWidth, top + drawnHeight,
        left, top, 1, 1, scale, scale);
}

/**
 * Whether a film frame belongs on the screen at all. A program that hides its
 * video window (IVideoWindow's Visible) still plays the film -- its sound runs
 * and its clock advances -- and expects nothing drawn; a frame from a source
 * with no window record is shown as it always was.
 *
 * @param {Picture & { window?: { visible: boolean } }} frame
 * @returns {boolean}
 */
export function isShown(frame){
    return frame.window?.visible !== false;
}

/**
 * Where on the screen a film frame goes, when the program placed its video
 * window: IVideoWindow's rectangle is in its owner's client coordinates -- the
 * window is a child of the owner -- so it is moved by where that client area
 * begins on the screen, and cut to it as a child window is cut to its parent.
 *
 * Null when the film has the screen instead: a window with no owner is a
 * top-level window of its own, which on one screen is the whole of it;
 * full-screen mode covers the screen whatever the rectangle says; and an owner
 * that names no window, or a source with no window record, leaves nowhere else.
 *
 * @param {{ hwnd: number, window?: VideoWindow }} frame
 * @param {(hwnd: number) => Rect | null} clientOf  A window's client area on the screen.
 * @param {{ width: number, height: number }} screen
 * @returns {Placement | null}
 */
export function placementOf(frame, clientOf, screen){
    const window = frame.window;
    if (!window || window.fullScreen === true || (frame.hwnd >>> 0) === 0)
    {
        return null;
    }
    const client = clientOf(frame.hwnd >>> 0);
    if (!client)
    {
        return null;
    }
    const left = client.left + window.left;
    const top = client.top + window.top;
    const target = { left, top, right: left + window.width, bottom: top + window.height };
    const visible = {
        left: Math.max(target.left, client.left, 0),
        top: Math.max(target.top, client.top, 0),
        right: Math.min(target.right, client.right, screen.width),
        bottom: Math.min(target.bottom, client.bottom, screen.height),
    };
    return {
        target,
        visible: visible.right > visible.left && visible.bottom > visible.top ? visible : null,
    };
}

/**
 * Draws a picture into a screen-sized buffer, stretched over a placed video
 * window: the whole picture over the whole window, on both axes whatever the
 * two shapes, which is what a video renderer does with the destination it
 * starts with -- its window's client area. Only the part that shows is drawn,
 * at the scale of the whole; everything else is black.
 *
 * Nearest neighbour, for the reason `fitFrame` gives.
 *
 * @param {Picture} picture
 * @param {Uint8Array} out   `width * height * 4` bytes, overwritten whole.
 * @param {number} width
 * @param {number} height
 * @param {Placement} placement  With `visible` inside the screen.
 * @param {number} [offset]  start of this writable piece in the whole surface
 */
export function stretchFrame(picture, out, width, height, { target, visible }, offset = 0){
    out.fill(0);
    const targetWidth = target.right - target.left;
    const targetHeight = target.bottom - target.top;
    if (!visible || picture.width <= 0 || picture.height <= 0
        || targetWidth <= 0 || targetHeight <= 0)
    {
        return;
    }
    drawPiece(picture, out, width, offset, visible.left, visible.top, visible.right,
        Math.min(height, visible.bottom), target.left, target.top, picture.width,
        picture.height, targetWidth, targetHeight);
}

/**
 * Restrict work to rows and pixels intersecting this guest memory span.
 * Keep the original scaling arithmetic for both windowed and fitted frames.
 * @param {Picture} picture @param {Uint8Array} out
 * @param {number} width @param {number} offset
 * @param {number} left @param {number} top @param {number} right @param {number} bottom
 * @param {number} x0 @param {number} y0 @param {number} xUnits @param {number} yUnits
 * @param {number} xScale @param {number} yScale
 */
function drawPiece(picture, out, width, offset, left, top, right, bottom,
    x0, y0, xUnits, yUnits, xScale, yScale)
{
    const first = Math.floor(offset / 4);
    const end = Math.ceil((offset + out.length) / 4);
    const lastRow = Math.min(bottom, Math.ceil(end / width));
    for (let y = Math.max(top, Math.floor(first / width)); y < lastRow; y++)
    {
        const row = Math.min(picture.height - 1, Math.floor((y - y0) * yUnits / yScale));
        const from = row * picture.width * 4;
        const start = Math.max(left, first - y * width);
        const limit = Math.min(right, end - y * width);
        let to = (y * width + start) * 4 - offset;
        for (let x = start; x < limit; x++, to += 4)
        {
            const at = from + Math.min(picture.width - 1,
                Math.floor((x - x0) * xUnits / xScale)) * 4;
            // A page boundary can split a pixel. Indexed stores on a
            // Uint8Array only reach the channels inside this piece.
            out[to] = picture.bgra[at];
            out[to + 1] = picture.bgra[at + 1];
            out[to + 2] = picture.bgra[at + 2];
            out[to + 3] = 0xff;
        }
    }
}

/**
 * The presenter reads the latest surface at flush. Replace its address
 * before freeing a superseded allocation, keeping the previous one live
 * if a larger frame cannot be drawn. The final surface belongs to the heap.
 * @param {{allocate: (size: number) => number, free: (address: number) => void}} heap
 * @param {{writeInto: import('./system/port.js').WriteInto}} memory
 */
export function filmSurface(heap, memory){
    let address = 0;
    let capacity = 0;
    /**
     * @param {(surface: any, window: number) => void} present
     * @param {Picture & {hwnd: number}} picture
     * @param {number} width @param {number} height @param {Placement | null} placement
     */
    return (present, picture, width, height, placement)=>{
        const needed = width * height * 4;
        if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0
            || !Number.isSafeInteger(needed) || needed > 0xffffffff)
        {
            return false;
        }
        const buffer = needed > capacity ? heap.allocate(needed) : address;
        if (!buffer)
        {
            return false;
        }
        try
        {
            memory.writeInto(buffer, needed, (piece, offset)=>{
                if (placement)
                {
                    stretchFrame(picture, piece, width, height, placement, offset);
                }
                else
                {
                    fitFrame(picture, piece, width, height, offset);
                }
            });
            present({ buffer, width, height, pitch: width * 4, bitCount: 32, palette: null },
                placement ? picture.hwnd >>> 0 : 0);
        }
        catch (e){
            if (buffer !== address)
            {
                heap.free(buffer);
            }
            throw e;
        }
        if (buffer !== address)
        {
            const old = address;
            address = buffer;
            capacity = needed;
            if (old)
            {
                heap.free(old);
            }
        }
        return true;
    };
}
