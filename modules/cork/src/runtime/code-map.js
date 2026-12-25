/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * code-map - what a scan of an image found (`scan.js`), as one flat body every thread of the
 * run reads where it lies: a head, 8 bytes a page of code and 16 bits a block. Every place in
 * it is an offset into the image, so it serves the image wherever it is loaded.
 *
 * It is read a byte at a time, for a body may lie at any address, and nothing is made to read
 * it. An offset it does not know is answered as unknown, never as an error.
 */

import { imageSteps } from '../image.js';
import { OWN_ROOM, taken } from '../scan-room.js';
import { hasX87, isLooped, isStart, isWeak, scanSteps } from '../scan.js';

/** Raised when what a scan finds or how it is kept changes: another version's is not read. */
export const CODE_MAP_VERSION = 2;

/** The head, a word each: the version, the first page, how many pages, how many blocks. */
const VERSION = 0, FIRST = 4, PAGES = 8, BLOCKS = 12, HEAD = 16;
/** A page: how many blocks lie before it, and the last start before it plus one, 0 for none. */
const PAGE = 8;
/** A block: its place in its page, and what it is. */
const PLACE = 0xfff, START = 0x1000, LOOPED = 0x2000, WEAK = 0x4000, ON_X87 = 0x8000;

/** @param {Uint8Array} map @param {number} at */
const half = (map, at)=>map[at] | map[at + 1] << 8;
/** @param {Uint8Array} map @param {number} at */
const word = (map, at)=>(half(map, at) | half(map, at + 2) << 16) >>> 0;

/**
 * The map of the image a file holds, made a step of a few milliseconds at a time; null where
 * the file is no image or has no code. 'later' is `imageSteps`', 'room' `scan-room.js`'s,
 * where the map lies too.
 *
 * @param {Parameters<typeof imageSteps>[0]} read
 * @param {import('../scan-room.js').Room} [room]
 * @returns {Generator<'later' | 'room' | undefined, Uint8Array | null, void>}
 */
export function *codeMapSteps(read, room = OWN_ROOM){
    const image = yield* imageSteps(read, room);
    if (image === null)
    {
        return null;
    }
    const scanned = yield* scanSteps(image, room);
    return writeCodeMap(scanned, yield* taken(room, codeMapBytes(scanned)));
}

/** @typedef {import('../scan.js').ScannedCode} ScannedCode */

/** The pages of code from the first block's to the last's. @param {ScannedCode} scanned */
const pagesOf = ({ blocks })=>(blocks.length === 0 ? 0
    : (blocks[blocks.length - 1] >>> 12) - (blocks[0] >>> 12) + 1);

/** @param {ScannedCode} scanned */
const codeMapBytes = scanned=>HEAD + pagesOf(scanned) * PAGE + scanned.blocks.length * 2;

/** What a scan found, as the body. @param {ScannedCode} scanned */
export const packCodeMap = scanned=>writeCodeMap(scanned, new Uint8Array(codeMapBytes(scanned)));

/** @param {ScannedCode} scanned @param {Uint8Array} map  of `codeMapBytes` */
function writeCodeMap(scanned, map){
    const { blocks, marks } = scanned;
    const count = blocks.length;
    const first = count === 0 ? 0 : blocks[0] >>> 12;
    const pages = pagesOf(scanned);
    const view = new DataView(map.buffer, map.byteOffset, map.length);
    view.setUint32(VERSION, CODE_MAP_VERSION, true);
    view.setUint32(FIRST, first, true);
    view.setUint32(PAGES, pages, true);
    view.setUint32(BLOCKS, count, true);
    const rows = HEAD + pages * PAGE;
    let last = 0;
    for (let page = 0, k = 0; page < pages; page++)
    {
        view.setUint32(HEAD + page * PAGE, k, true);
        view.setUint32(HEAD + page * PAGE + 4, last, true);
        for (; k < count && (blocks[k] >>> 12) - first === page; k++)
        {
            const start = isStart(marks[k]);
            last = start ? blocks[k] + 1 : last;
            view.setUint16(rows + k * 2, blocks[k] & PLACE | (start ? START : 0)
                | (isLooped(marks[k]) ? LOOPED : 0) | (isWeak(marks[k]) ? WEAK : 0)
                | (hasX87(marks[k]) ? ON_X87 : 0), true);
        }
    }
    return map;
}

/** Whether a body is a map of this version, whole.
 * @param {Uint8Array} map */
export const isCodeMap = map=>map.length >= HEAD && word(map, VERSION) === CODE_MAP_VERSION
    && map.length === HEAD + word(map, PAGES) * PAGE + word(map, BLOCKS) * 2;

/**
 * Where in the map the last block at or before `offset` in its page lies, or -1.
 *
 * @param {Uint8Array} map @param {number} offset
 */
function blockBefore(map, offset){
    const page = (offset >>> 12) - word(map, FIRST);
    const pages = word(map, PAGES);
    if (page < 0 || page >= pages)
    {
        return -1;
    }
    const rows = HEAD + pages * PAGE;
    const from = word(map, HEAD + page * PAGE);
    let low = from;
    let high = page + 1 < pages ? word(map, HEAD + (page + 1) * PAGE) : word(map, BLOCKS);
    while (low < high)
    {
        const mid = low + high >>> 1;
        if ((half(map, rows + mid * 2) & PLACE) <= (offset & PLACE))
        {
            low = mid + 1;
        }
        else
        {
            high = mid;
        }
    }
    return low === from ? -1 : rows + (low - 1) * 2;
}

/**
 * The start of the function the block at `offset` is of - the last one at or before it - or -1.
 * Of an address that is no block of the map's it knows nothing, that of its function least of
 * all: what runs there may be code unpacked over the file's.
 *
 * @param {Uint8Array} map @param {number} offset
 */
export function functionAt(map, offset){
    const at = blockBefore(map, offset);
    if (at < 0 || (half(map, at) & PLACE) !== (offset & PLACE))
    {
        return -1;
    }
    const page = offset >>> 12;
    const row = HEAD + (page - word(map, FIRST)) * PAGE;
    const first = HEAD + word(map, PAGES) * PAGE + word(map, row) * 2;
    for (let k = at; k >= first; k -= 2)
    {
        const block = half(map, k);
        if (block & START)
        {
            return page * 0x1000 + (block & PLACE);
        }
    }
    return word(map, row + 4) - 1;
}

/** The marks of the block that starts at `offset`, 0 where none is known to.
 * @param {Uint8Array} map @param {number} offset */
function marksAt(map, offset){
    const at = blockBefore(map, offset);
    const block = at < 0 ? 0 : half(map, at);
    return at < 0 || (block & PLACE) !== (offset & PLACE) ? 0 : block & ~PLACE | 1;
}

/** Whether a block is known to start at `offset`.
 * @param {Uint8Array} map @param {number} offset */
export const isBlockIn = (map, offset)=>marksAt(map, offset) !== 0;
/** Whether it lies on a loop of its function.
 * @param {Uint8Array} map @param {number} offset */
export const isLoopedIn = (map, offset)=>(marksAt(map, offset) & LOOPED) !== 0;
/** Whether a function starts there that only data points at: code only once it has run.
 * @param {Uint8Array} map @param {number} offset */
export const isWeakIn = (map, offset)=>(marksAt(map, offset) & WEAK) !== 0;
/** Whether the function that starts there is on the x87 stack itself, not by a callee alone.
 * @param {Uint8Array} map @param {number} offset */
export const hasX87In = (map, offset)=>(marksAt(map, offset) & ON_X87) !== 0;
