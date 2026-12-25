/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * code-maps - the maps of a run's images (`code-map.js`), one body each in the run's cache:
 * made once a process, whichever thread asks, read in place by every thread, and kept for the
 * next run. A map is named by where its image's file lies there, not by where a process
 * loaded it.
 */

import { CODE_MAP_VERSION, isCodeMap, packCodeMap } from './code-map.js';

/** @typedef {import('../../../core/src/system/laid-image.js').BodiesPlace} BodiesPlace */
/** @typedef {import('@bottlify/cellar').Reader} Reader */
/** The maps' names in the run's cache, kept for the next run (`cacheSpace`).
 * @typedef {{ look: (key: string) => 'hot' | 'cold' | null,
 *     put: (key: string, map: Uint8Array) => boolean,
 *     with: <T>(key: string, read: (map: Uint8Array) => T) => T | undefined }} CodeMaps */

/** The space of the run's cache the maps lie in. */
export const CODE_MAPS = 'code-maps';
/** An image's word: its code runs hot; its map is made or being made. */
export const SCAN_HOT = 1, SCAN_TAKEN = 2;
/** Of an image with no code: kept as any, or every start would look at the file again. */
const NONE = packCodeMap({ blocks: new Int32Array(0), marks: new Uint8Array(0) });

/** A map's name in its space. @param {BodiesPlace} place */
export const codeMapKey = ({ space, prefix, firstBlock, size })=>
    `${CODE_MAP_VERSION}/${space}/${prefix}${firstBlock}/${size}`;

/**
 * An image's file read where it lies in the run's cache, for `codeMapSteps`: what is not in
 * memory is told to `missing` by its key in the file's space, and the read answers false.
 *
 * @param {Pick<Reader, 'with'>} reader @param {BodiesPlace} place
 * @param {(key: string) => void} missing
 * @returns {(offset: number, into: Uint8Array) => boolean}
 */
export function fileIn(reader, { space, prefix, firstBlock, blockSize, size }, missing){
    return (offset, into)=>{
        into.fill(0);
        const end = Math.min(size, offset + into.length);
        let here = true;
        for (let at = offset; at < end;)
        {
            const block = Math.floor(at / blockSize);
            const from = at - block * blockSize;
            const to = Math.min(end - block * blockSize, blockSize);
            const key = `${prefix}${firstBlock + block}`;
            const place = at - offset;
            if (reader.with(`${space}/${key}`,
                body=>(into.set(body.subarray(from, to), place), true)) !== true)
            {
                missing(key);
                here = false;
            }
            at += to - from;
        }
        return here;
    };
}

/**
 * What `read` answers of an image's map, lent where it lies; undefined where there is none in
 * memory, and the code is formed as without one. One gone to the disk is asked back for later.
 *
 * @template T
 * @param {Pick<Reader, 'with'>} reader @param {BodiesPlace} place
 * @param {(map: Uint8Array) => T} read
 * @returns {T | undefined}
 */
export const withCodeMap = (reader, place, read)=>
    reader.with(`${CODE_MAPS}/${codeMapKey(place)}`, map=>(isCodeMap(map) ? read(map) : undefined));

/**
 * Whether the code at an address of an image is the file's still, which is all a map knows of:
 * a bit of `changed` for each 64 KiB of the space says it may be the program's by now, unpacked
 * or patched.
 *
 * @param {Int32Array} changed @param {number} address
 */
export function isFiles(changed, address){
    const frame = Math.floor(address / 0x10000);
    return (Atomics.load(changed, frame >>> 5) & 1 << (frame & 31)) === 0;
}

/**
 * Has an image's map made and kept, unless the run has one or another thread of the process
 * makes it: whether this call kept it. Two processes at one image at once may both scan it, to
 * the same bytes. `words` at `at` is the image's word, shared by the process's threads and 0 as
 * it is mapped; `make` answers null for no code.
 *
 * @param {Pick<CodeMaps, 'look' | 'put'>} maps @param {BodiesPlace} place
 * @param {(place: BodiesPlace) => Promise<Uint8Array | null>} make
 * @param {Int32Array} words @param {number} at @returns {Promise<boolean>}
 */
export async function keepCodeMap(maps, place, make, words, at){
    const key = codeMapKey(place);
    if (Atomics.or(words, at, SCAN_TAKEN) & SCAN_TAKEN || maps.look(key) !== null)
    {
        return false;
    }
    let kept = false;
    try
    {
        kept = maps.put(key, await make(place) ?? NONE);
        if (!kept)
        {
            throw new Error('no room for the map');
        }
        return true;
    }
    finally
    {
        if (!kept)
        {
            Atomics.and(words, at, ~SCAN_TAKEN);
        }
    }
}
