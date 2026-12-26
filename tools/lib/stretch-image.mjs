/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The images a recorded stretch ran, from their files: a record holds the guest's memory and
 * not where it came from, so regions formed by an image's functions (cork's `functionStarts`,
 * `functionStops`) are formed as with no map of any, and a count of them is a count of nothing.
 */

import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { headOf } from '../../modules/cork/src/image.js';
import { codeMapSteps } from '../../modules/cork/src/runtime/code-map-made.js';
import { SCAN_HOT, SCAN_TAKEN } from '../../modules/cork/src/runtime/code-maps.js';
import { finish, readerOf } from '../../modules/cork/src/testing/images.js';

const PAGE = 0x1000, FRAME = 0x10000;
/** A page of the file's code moved to another base differs in its fixups alone. */
const ALIKE = 0.8;

/**
 * An image as it lies in a played stretch's memory: its map, and which of its frames hold code
 * the program changed. An error where the memory has none of its code.
 *
 * @param {any} host  one the record has been played on @param {string} given  FILE[@BASE],
 *     the base in hex, the file's own unless given
 */
export function imageAt(host, given){
    const [, path, at] = /** @type {RegExpExecArray} */ (/^(.*?)(?:@([0-9a-f]+))?$/i.exec(given));
    const file = new Uint8Array(readFileSync(path));
    const head = headOf(file);
    const map = finish(codeMapSteps(readerOf(file)));
    if (head === null || map === null)
    {
        throw new Error(`not measured: ${basename(path)} is no image, or has no code`);
    }
    const base = at === undefined ? head.base : Number.parseInt(at, 16);
    const changed = new Int32Array(Math.ceil((base + head.size) / FRAME / 32) + 1);
    const pages = { met: 0, same: 0 };
    for (const { start, stored, offset } of head.sections.filter(one=>one.code))
    {
        for (let page = start; page < stored; page += PAGE)
        {
            const bytes = file.subarray(offset + page - start,
                offset + Math.min(page + PAGE, stored) - start);
            const there = host.backed(Math.floor((base + page) / FRAME))
                ? host.readPhysical(base + page, bytes.length) : new Uint8Array(0);
            // One the record has not is one the program never met.
            if (!there.some((/** @type {number} */ byte)=>byte !== 0))
            {
                continue;
            }
            pages.met++;
            const same = bytes.reduce((sum, byte, i)=>sum + Number(byte === there[i]), 0);
            if (same >= bytes.length * ALIKE)
            {
                pages.same++;
                continue;
            }
            const frame = Math.floor((base + page) / FRAME);
            changed[frame >>> 5] |= 1 << (frame & 31);
        }
    }
    if (pages.same === 0)
    {
        throw new Error(`not measured: no image found, of ${basename(path)} at 0x${
            base.toString(16)} the record has no page of code (${pages.met} pages there are`
            + ' other code); say where the run had it, FILE@BASE');
    }
    return { name: basename(path), base, size: head.size, map, changed, pages };
}

/**
 * Tells a host's translator of an image before a play, its map made.
 *
 * @param {any} host @param {ReturnType<typeof imageAt>} image
 */
export function tellImage(host, { base, size, map, changed }){
    const { imageMapped } = host.cork();
    if (typeof imageMapped !== 'function')
    {
        throw new Error('not measured: this tree\'s translator takes no image');
    }
    imageMapped({ from: base, end: base + size, words: Int32Array.of(SCAN_HOT | SCAN_TAKEN),
        at: 0, changed, live: ()=>true,
        place: { space: 'files', prefix: '', firstBlock: 0, blockSize: PAGE, size },
        maps: { look: ()=>'hot', put: ()=>false,
            with: (/** @type {string} */ _, /** @type {(map: Uint8Array) => any} */ read)=>
                read(map) } });
}

/**
 * Refuses a play that would say nothing of what it was asked for: regions by functions with no
 * image given, or images with regions formed as without them.
 *
 * @param {Record<string, any>} cork @param {string[]} images
 */
export function askedAlike(cork, images){
    const by = cork.functionStarts === true || cork.functionStops === true;
    if (by && images.length === 0)
    {
        throw new Error('not measured: functionStarts and functionStops need the image: give'
            + ' --image FILE[@BASE] for each the stretch ran');
    }
    if (!by && images.length > 0)
    {
        throw new Error('not measured: --image serves functionStarts and functionStops, and'
            + ' --cork asks for neither');
    }
}
