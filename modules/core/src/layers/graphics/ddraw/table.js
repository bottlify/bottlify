/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The crate's table of DirectDraw's objects (`d3d-device-rust`, `dd_*`) as this thread reads it: an
 * object is a number, and here the row it is at. Nothing of what a program can observe of it is
 * kept beside the row: a field is read there, a call is the crate's.
 */

import { bufferReaching } from '@bottlify/cellar';
import { write } from '../../../system/layout.js';
import { bufferPort } from '../../../system/port.js';
import { createDirectDrawState } from '../d3d-device-rust/direct-draw.js';
import {
    DDERR_INVALIDPARAMS, DDERR_OUTOFMEMORY, DDPCAPS_1BIT, DDPCAPS_2BIT, DDPCAPS_4BIT,
    DDPCAPS_PRIMARYSURFACE, DDSD_CKDESTBLT, DDSD_CKSRCBLT, DDSD_ZBUFFERBITDEPTH, DD_OK,
} from './constants.js';
import { SURFACE_DESC, SURFACE_DESC2, writePixelFormat } from './structs.js';

export const HIGH = 2 ** 32;
/** An answer that asks for one more piece of the table (`dd_grow`). */
export const NEED_ROWS = 0x40000000;
const ROW_WORDS = 537;
const PIECE = 64;
const ROWS = 16384;

/** An object's words in its row, by the crate's names (`lib.rs`, `mod direct_draw`). */
export const AT = Object.freeze({
    REFS: 2, VERSION: 4, CAPS: 5, W: 6, H: 7, LEVEL: 16, INACTIVE: 18, MODE: 19, ENTRIES: 16,
    PIXELS: 272, LISTED: 6, RECTS: 7, WINDOW: 9, CAPS2: 16, FORMAT: 17, FLAGS: 18, BITS: 20,
    PITCH: 25, BASE: 26, LENGTH: 28, USER: 29, IMPLICIT: 30, LEVELS: 31, BACKS: 32,
    LOST: 34, UNIQUE: 35, DIRTY: 37, PAL: 38, CLIPPER: 39, DC: 40,
    MIP: 42, PREV: 48, NEXT: 49, KEYS: 54, LAST: 55, VALUES: 56, HISTORY: 60,
    LOCKS: 64, GAMMA_SET: 145, ABOVE: 534,
});
/** The row of one gone: nothing of it is there to read. */
const GONE = new Uint32Array(ROW_WORDS);

/** What a call is asked, by the crate's numbers. */
export const REF = Object.freeze({ COUNT: 0, ADD: 1, RELEASE: 2, HANDED: 3, ALL: 4 });
export const PALETTE = Object.freeze({ CREATE: 0, SET: 1 });
export const CLIP = Object.freeze({ CREATE: 0, LIST: 1, READ: 2, CHANGED: 3, WINDOW: 4, AREA: 5 });

/** What a call's arguments and answers take in the table's own room, the widest first. */
const DESK_BYTES = 2176;
/** Where in it each lies: apart from one another, for a call that takes several. */
export const DESK = Object.freeze({ MAIN: 0, TO: 2056, FROM: 2072, FX: 2088, OUT: 2120 });

/** Rectangles of a clip list that are read in its row: a longer one goes by a room of its own. */
const RECTS_IN_ROW = 128;
/** Where the table's first rows begin, by word from its head. */
const HEAD_WORDS = 272;

/** How many entries a palette holds, by its caps. @param {number} caps */
export const paletteSize = caps=>((caps & DDPCAPS_1BIT) !== 0 ? 2 : (caps & DDPCAPS_2BIT) !== 0 ? 4
    : (caps & DDPCAPS_4BIT) !== 0 ? 16 : 256);

/**
 * @typedef {{ left: number, top: number, right: number, bottom: number }} Rect
 * @typedef {{ low: number, high: number }} ColorKey
 */

/**
 * @typedef {Object} SurfaceRequest
 * @property {number} flags       dwFlags, saying which of the rest was filled in.
 * @property {number} caps
 * @property {number} [caps2]
 * @property {number} [width]
 * @property {number} [height]
 * @property {number} [backBufferCount]
 * @property {number} [mipMapCount]      dwMipMapCount, when DDSD_MIPMAPCOUNT names it.
 * @property {number} [zBufferBitDepth]  dwZBufferBitDepth, in the older layout.
 * @property {import('./structs.js').PixelFormatFields} [pixelFormat]
 * @property {ColorKey} [srcColorKey]   ddckCKSrcBlt, when DDSD_CKSRCBLT names it.
 * @property {ColorKey} [destColorKey]  ddckCKDestBlt, when DDSD_CKDESTBLT names it.
 * @property {number} [pitch]           lPitch, when DDSD_PITCH names it.
 * @property {number} [surfacePointer]  lpSurface, when DDSD_LPSURFACE names it.
 */

/**
 * The table of a process's DirectDraw objects, on the thread its engine runs on: the crate's, with
 * its rows read in place, the room a call's arguments go through, and the object each number is
 * held as. All the process's roots share it: a blit may go from one's surface to another's.
 *
 * cold: one for a process
 */
export class DirectDrawTable {
    /**
     * What each number is, in the order they were made.
     *
     * @type {Map<number, { end: () => void, recoloured?: (palette: Palette) => void }>}
     */
    objects = new Map();
    /** What to look at once a reference has gone. @type {(() => void)[]} */
    roots = [];
    /** @type {Uint32Array[]} */
    #pieces = [];
    #settling = false;
    #told = false;

    /**
     * @param {import('../../../system/slot-rows.js').Run} run
     * @param {{ pointerSize: 4 | 8,
     *     scratches: (name: string) => import('../../cache/scratch.js').Scratch,
     *     divergence?: (api: string, detail: string, severity?: 'loss') => void }} options
     *     scratches  rooms in the run's memory
     */
    constructor(run, { pointerSize, scratches, divergence }){
        this.run = run;
        this.divergence = divergence;
        this.pointerSize = pointerSize;
        this.state = createDirectDrawState(run, { rows: PIECE, pointerSize, apart: true });
        this.native = this.state.native;
        this.head = this.state.head;
        this.rooms = { source: scratches('ddraw/source'), dest: scratches('ddraw/dest'),
            work: scratches('ddraw/work') };
        this.#pieces.push(this.#rowsAt(this.head + HEAD_WORDS));
        // Of two, the one that lies within four gigabytes' bound: one high word serves it all.
        this.room = run.place(DESK_BYTES * 2, { name: 'ddraw' });
        const across = Math.floor(this.room / HIGH)
            !== Math.floor((this.room + DESK_BYTES - 1) / HIGH);
        const desk = across ? this.room + DESK_BYTES : this.room;
        this.hi = Math.floor(desk / HIGH) | 0;
        this.main = (desk + DESK.MAIN) | 0;
        this.to = (desk + DESK.TO) | 0;
        this.from = (desk + DESK.FROM) | 0;
        this.fx = (desk + DESK.FX) | 0;
        this.out = (desk + DESK.OUT) | 0;
        const buffer = bufferReaching(run.memory, desk + DESK_BYTES);
        this.words = new Int32Array(buffer, desk, DESK_BYTES / 4);
        this.port = bufferPort(new Uint8Array(buffer, desk, DESK_BYTES), pointerSize);
    }

    /** @param {number} word */
    #rowsAt(word){
        const at = word * 4;
        const bytes = PIECE * ROW_WORDS * 4;
        return new Uint32Array(bufferReaching(this.run.memory, at + bytes), at, bytes / 4);
    }

    /** The rows an object's is among; `offsetOf` where it begins. @param {number} id */
    rowsOf(id){
        return this.#pieces[Math.floor(id % ROWS / PIECE)];
    }

    /** @param {number} id */
    offsetOf(id){
        return id % PIECE * ROW_WORDS;
    }

    /** The number a call answered with. */
    answered(){
        return this.words[DESK.OUT / 4] >>> 0;
    }

    /** One more piece of the table, by word; 0 where the run has no memory for it. */
    #grown(){
        try
        {
            return this.state.grow();
        }
        catch (e){
            this.lost(`more objects than ${this.objects.size}: ${/** @type {any} */ (e).message}`);
            return 0;
        }
    }

    /** A program's call refused for want of room in the table, the first of them said.
     * @param {string} what */
    lost(what){
        if (!this.#told)
        {
            this.#told = true;
            this.divergence?.('DirectDraw', `no room for ${what}`, 'loss');
        }
    }

    /**
     * A call that makes objects, made again as the table grows for them.
     *
     * @param {() => number} call
     */
    making(call){
        for (;;)
        {
            const hr = call() >>> 0;
            const word = hr === NEED_ROWS ? this.#grown() : 0;
            if (word === 0)
            {
                if (hr === DDERR_OUTOFMEMORY)
                {
                    this.lost(`what was asked beside ${this.objects.size} objects of ${ROWS}`);
                }
                return hr === NEED_ROWS ? DDERR_OUTOFMEMORY : hr;
            }
            this.#pieces.push(this.#rowsAt(word));
        }
    }

    /** @param {number} at  a place of the desk, in bytes
     * @param {Rect} rect */
    putRect(at, rect){
        const { words } = this;
        words[at / 4] = rect.left;
        words[at / 4 + 1] = rect.top;
        words[at / 4 + 2] = rect.right;
        words[at / 4 + 3] = rect.bottom;
    }

    /**
     * Writes a request where the crate reads a descriptor, as the version's own structure.
     *
     * @param {SurfaceRequest} request @param {number} version
     */
    putDescriptor(request, version){
        const { port } = this;
        const layout = (version >= 4 ? SURFACE_DESC2 : SURFACE_DESC).at(this.pointerSize);
        this.words.fill(0, 0, layout.SIZE / 4);
        port.set32(layout.dwSize, layout.SIZE);
        port.set32(layout.dwFlags, request.flags | (request.srcColorKey ? DDSD_CKSRCBLT : 0)
            | (request.destColorKey ? DDSD_CKDESTBLT : 0));
        port.set32(layout.dwHeight, request.height ?? 0);
        port.set32(layout.dwWidth, request.width ?? 0);
        port.set32(layout.lPitch, request.pitch ?? 0);
        port.set32(layout.dwBackBufferCount, request.backBufferCount ?? 0);
        // One place for both: a depth buffer has no levels.
        port.set32(layout.dwMipMapCount, (request.flags & DDSD_ZBUFFERBITDEPTH) !== 0
            ? request.zBufferBitDepth ?? 16 : request.mipMapCount ?? 0);
        write(port, 0, layout, 'lpSurface', request.surfacePointer ?? 0);
        port.set32(layout.dwCaps, request.caps);
        if (version >= 4)
        {
            port.set32(layout.dwCaps2, request.caps2 ?? 0);
        }
        writePixelFormat(port, layout.ddpfPixelFormat, request.pixelFormat ?? NO_FORMAT);
        for (const [key, offset] of /** @type {const} */ ([
            [request.srcColorKey, layout.ddckCKSrcBlt],
            [request.destColorKey, layout.ddckCKDestBlt]]))
        {
            port.set32(offset, key?.low ?? 0);
            port.set32(offset + 4, key?.high ?? 0);
        }
    }

    /**
     * After a call that may have dropped a reference: what it ended is told of and its memory given
     * back, in the order it went.
     */
    settle(){
        // What is told may let go of more: that is met by the loop it is told from.
        if (this.#settling)
        {
            return;
        }
        this.#settling = true;
        try
        {
            const { native, head } = this;
            for (let id = native.dd_left(head, 0); id !== 0; id = native.dd_left(head, 1))
            {
                const gone = this.objects.get(id >>> 0);
                this.objects.delete(id >>> 0);
                gone?.end();
            }
            // From the last: one that has gone takes itself off.
            for (let index = this.roots.length - 1; index >= 0; index--)
            {
                this.roots[index]?.();
            }
        }
        finally
        {
            this.#settling = false;
        }
    }

    /** @param {number} id  0 for none */
    at(id){
        return this.objects.get(id >>> 0) ?? null;
    }

    dispose(){
        this.objects.clear();
        this.roots.length = 0;
        Object.values(this.rooms).forEach(room=>room.release());
        this.state.dispose();
        this.run.give(this.room);
    }
}

const NO_FORMAT = Object.freeze({ size: 0x20, flags: 0, fourCC: 0, bitCount: 0, redMask: 0,
    greenMask: 0, blueMask: 0, alphaMask: 0 });

/** What an object of any kind is: a number, and the row it is at. */
export class Held {
    /** @param {DirectDrawTable} table @param {number} id */
    constructor(table, id){
        this.table = table;
        this.id = id;
        this.row = table.rowsOf(id);
        this.offset = table.offsetOf(id);
        table.objects.set(id, /** @type {any} */ (this));
    }

    /** @param {number} at */
    word(at){
        return this.row[this.offset + at];
    }

    get refCount(){
        return this.word(AT.REFS);
    }

    get destroyed(){
        return this.row === GONE;
    }

    get caps(){
        return this.word(AT.CAPS);
    }

    /** Its row is another's from now on. */
    end(){
        this.row = GONE;
        this.offset = 0;
    }

    /** @param {number} op @param {number} group */
    counted(op, group){
        if (this.row === GONE)
        {
            return 0;
        }
        const left = this.table.native.dd_ref(this.table.head, this.id, op, group);
        if (op === REF.RELEASE)
        {
            this.table.settle();
        }
        return left;
    }
}

/** A palette: its entries, and the pixels a drawing surface holds for them. */
export class Palette extends Held {
    addRef(){
        return this.counted(REF.ADD, 0);
    }

    release(){
        return this.counted(REF.RELEASE, 0);
    }

    get size(){
        return paletteSize(this.caps);
    }

    /** As PALETTEENTRY dwords, in place. */
    get entries(){
        return this.row.subarray(this.offset + AT.ENTRIES, this.offset + AT.ENTRIES + this.size);
    }

    /** As pixels, in place. */
    get pixels(){
        return this.row.subarray(this.offset + AT.PIXELS, this.offset + AT.PIXELS + this.size);
    }

    /** @param {number} start @param {ArrayLike<number>} values  PALETTEENTRY dwords */
    setEntries(start, values){
        const { table } = this;
        if (start < 0 || start + values.length > this.size)
        {
            return DDERR_INVALIDPARAMS;
        }
        table.words.set(values, 0);
        const hr = table.native.dd_palette(table.head, this.id, PALETTE.SET, start, values.length,
            0, 0, table.main, table.hi, -1, 0, 0, 0) >>> 0;
        // The screen shows the primary through its palette: a new entry is on it at once, with no
        // blit, which is how a program fades its picture in and out.
        if (hr === DD_OK && (this.caps & DDPCAPS_PRIMARYSURFACE) !== 0)
        {
            for (const one of table.objects.values())
            {
                one.recoloured?.(this);
            }
        }
        return hr;
    }

    /** @param {number} start @param {number} count @returns {{ hr: number, entries: number[] }} */
    getEntries(start, count){
        return start < 0 || count < 0 || start + count > this.size
            ? { hr: DDERR_INVALIDPARAMS, entries: [] }
            : { hr: DD_OK, entries: Array.from(this.entries.subarray(start, start + count)) };
    }
}

/** A clipper: a list of its own, or a window whose visible part is given with each blit. */
export class Clipper extends Held {
    addRef(){
        return this.counted(REF.ADD, 0);
    }

    release(){
        return this.counted(REF.RELEASE, 0);
    }

    /** @returns {Rect[]} */
    get clipList(){
        const { table } = this;
        const count = this.word(AT.RECTS);
        let words = /** @type {ArrayLike<number>} */ (this.row);
        let at = this.offset + AT.ENTRIES;
        if (count > RECTS_IN_ROW)
        {
            words = this.#longList(count * 16 + 8);
            at = 2;
            const place = /** @type {Int32Array} */ (words).byteOffset;
            table.native.dd_clip(table.head, this.id, CLIP.READ, 0, place | 0,
                Math.floor(place / HIGH) | 0, -1);
        }
        return Array.from({ length: count }, (_, index)=>({
            left: words[at + index * 4] | 0, top: words[at + index * 4 + 1] | 0,
            right: words[at + index * 4 + 2] | 0, bottom: words[at + index * 4 + 3] | 0 }));
    }

    /** Room for a list longer than a row's. @param {number} bytes */
    #longList(bytes){
        const room = this.table.rooms.work.bytes(bytes);
        return new Int32Array(room.buffer, room.byteOffset, bytes / 4);
    }

    /** Whether it has a list of its own: none until one is set, and none after a null. */
    get listed(){
        return this.word(AT.LISTED) !== 0;
    }

    get window(){
        return this.word(AT.WINDOW);
    }

    /** @param {number} op @param {readonly Rect[] | null} rects */
    #put(op, rects){
        const { table } = this;
        const count = rects?.length ?? 0;
        const words = count > RECTS_IN_ROW ? this.#longList(count * 16) : table.words;
        rects?.forEach(({ left, top, right, bottom }, index)=>
            words.set([left, top, right, bottom], index * 4));
        const at = words.byteOffset;
        return table.making(()=>table.native.dd_clip(table.head, this.id, op, count,
            rects ? at | 0 : 0, rects ? Math.floor(at / HIGH) | 0 : 0, -1));
    }

    /**
     * A clipper bound to a window takes its list from it, and one set by hand is refused. Null
     * takes the list away (Wine's test_clipper_blt).
     *
     * @param {readonly Rect[] | null} rects
     */
    setClipList(rects){
        return this.#put(CLIP.LIST, rects);
    }

    /** What is seen of its window as a blit is made. @param {readonly Rect[]} rects  one or none */
    seen(rects){
        this.#put(CLIP.AREA, rects);
    }

    /** @param {number} handle */
    setHWnd(handle){
        const { table } = this;
        return table.native.dd_clip(table.head, this.id, CLIP.WINDOW, handle, 0, 0, 0) >>> 0;
    }

    /** Whether the list moved since the last time this was asked. */
    isClipListChanged(){
        const { table } = this;
        return table.native.dd_clip(table.head, this.id, CLIP.CHANGED, 0, 0, 0, 0) !== 0;
    }
}
