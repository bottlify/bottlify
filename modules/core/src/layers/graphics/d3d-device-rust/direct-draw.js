/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { rustModule } from '../../../system/rust-module.js';
import { D3D_DEVICE_32, D3D_DEVICE_64 } from './device.bytes.js';

/** @typedef {[lo: number, hi: number, ready: number]} Span */
/** @typedef {[head: number, id: number, op: number]} Call */
/** @typedef {(...args: [...Call, a: number, b: number, c: number, d: number,
 *     ...Span]) => number} Method */
/** @typedef {{ dd_left: (head: number, heard: number) => number,
 *     dd_named: (head: number, id: number, field: number) => number,
 *     dd_place: (head: number, id: number, what: number, lo: number, hi: number) => number
 *     }} Apart */
/** @typedef {{ dd_bytes: (rows: number) => number, dd_piece: () => number,
 *     dd_grow: (head: number, at: number) => number, dd_whole: (head: number) => number,
 *     dd_open: (head: number, bytes: number, rows: number, width: number,
 *     hl: number, hh: number, gl: number, gh: number, sl: number, sh: number) => number,
 *     dd_root: Method, dd_surface: Method,
 *     dd_ref: (...args: [...Call, via: number]) => number,
 *     dd_clip: (...args: [...Call, value: number, ...Span]) => number,
 *     dd_palette: (...args: [...Call, a: number, count: number, v: number, outer: number,
 *     ...Span, ...Span]) => number } & Apart} Objects */
/** @typedef {{ dd_create: (...args: [head: number, root: number, version: number,
 *     outer: number, unsupportedFormat: number, ...Span, ...Span, ...Span]) => number,
 *     dd_desc: (...args: [...Call, version: number, flags: number, ...Span, ...Span,
 *     resident: number]) => number,
 *     dd_blt: (...args: [head: number, dst: number, src: number, version: number,
 *     fast: number, flags: number, x: number, y: number, ...Span, ...Span, ...Span,
 *     readable: number, writable: number, ...Span]) => number } & Objects} DirectDraw */

/**
 * One engine thread's DirectDraw placement. Disconnect raw imports before disposal.
 * @param {import('../../../system/slot-rows.js').Run} run
 * @param {{ rows: number, pointerSize: 4 | 8, apart?: boolean,
 *     guestRange?: { backing: number, address: number, bytes: number } }} options
 *     apart  its surfaces lie by the program's addresses, wherever the memory keeps them
 */
export function createDirectDrawState(run, { rows, pointerSize, apart = false, guestRange }){
    const high = 2 ** 32;
    const { backing = 0, address = 0, bytes: length = 0 } = guestRange ?? {};
    if (rows !== (rows >>> 0) || (pointerSize !== 4 && pointerSize !== 8)
        || (guestRange !== undefined && (backing <= 0 || address <= 0 || length <= 0
            || !Number.isSafeInteger(backing) || !Number.isSafeInteger(address)
            || !Number.isSafeInteger(length) || !Number.isSafeInteger(backing + length - 1)
            || !Number.isSafeInteger(address + length - 1))))
    {
        throw new RangeError('Invalid DirectDraw placement');
    }
    const native = /** @type {DirectDraw} */ (/** @type {unknown} */ (
        rustModule(run.memory, D3D_DEVICE_32, D3D_DEVICE_64)));
    const bytes = native.dd_bytes(rows);
    if (!bytes)
    {
        throw new RangeError('DirectDraw object capacity out of range');
    }
    const at = run.place(bytes, { name: 'ddraw' });
    let head = at / 4;
    if (head !== (head >>> 0) || native.dd_open(head, bytes, rows,
        pointerSize | (apart ? 256 : 0), backing >>> 0, Math.floor(backing / high), address >>> 0, Math.floor(address / high),
        length >>> 0, Math.floor(length / high)) !== 0)
    {
        run.give(at);
        throw new Error('DirectDraw placement refused');
    }
    /** The pieces the table grew by, as bytes. @type {number[]} */
    const pieces = [];
    // cold: one placement and its raw wasm exports for this process.
    return {
        native,
        bytes,
        get head(){
            return head;
        },
        /** Room for 64 objects more, where a call asked for it: the word its rows begin at, or 0
         * where the table is at its most. The memory's own refusal is thrown. */
        grow(){
            const piece = run.place(native.dd_piece(), { name: 'ddraw' });
            if (native.dd_grow(head, piece / 4) !== 0)
            {
                run.give(piece);
                return 0;
            }
            pieces.push(piece);
            return piece / 4;
        },
        dispose(){
            if (head)
            {
                head = 0;
                pieces.forEach(piece=>run.give(piece)); // cold: as above.
                run.give(at);
            }
        },
    };
}
