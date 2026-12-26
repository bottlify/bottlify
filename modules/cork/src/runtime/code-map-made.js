/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** code-map-made - an image scanned (`scan.js`) and what was found laid as `code-map.js` reads it. */

import { imageSteps } from '../image.js';
import { OWN_ROOM, taken } from '../scan-room.js';
import { hasX87, isLooped, isStart, isWeak, scanSteps } from '../scan.js';
import { BLOCKS, CODE_MAP_VERSION, FIRST, HEAD, LOOPED, ON_X87, PAGE, PAGES, PLACE, START, VERSION,
    WEAK } from './code-map.js';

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
