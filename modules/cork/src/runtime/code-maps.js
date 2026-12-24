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

import { reserveFlags } from '@bottlify/cellar';
import { CODE_MAP_VERSION, isCodeMap, packCodeMap } from './code-map.js';

/** @typedef {import('../../../core/src/system/laid-image.js').BodiesPlace} BodiesPlace */
/** @typedef {import('@bottlify/cellar').Reader} Reader */

const KEPT = reserveFlags({ disk: 'kept' });
/** Of an image with no code: kept as any, or every start would look at the file again. */
const NONE = packCodeMap({ blocks: new Int32Array(0), marks: new Uint8Array(0) });

/** @param {BodiesPlace} place */
export const codeMapName = ({ space, prefix, firstBlock, size })=>
    `code-maps/${CODE_MAP_VERSION}/${space}/${prefix}${firstBlock}/${size}`;

/**
 * An image's file read where it lies in the run's cache, for `codeMapSteps`: what is not in
 * memory is told to `missing` by its body's name, and the read answers false.
 *
 * @param {Pick<Reader, 'with'>} reader @param {BodiesPlace} place
 * @param {(name: string) => void} missing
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
            const name = `${space}/${prefix}${firstBlock + block}`;
            const place = at - offset;
            if (reader.with(name, body=>(into.set(body.subarray(from, to), place), true)) !== true)
            {
                missing(name);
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
 * @param {Pick<Reader, 'with'>} reader @param {string} name  `codeMapName`'s
 * @param {(map: Uint8Array) => T} read
 * @returns {T | undefined}
 */
export const withCodeMap = (reader, name, read)=>
    reader.with(name, map=>(isCodeMap(map) ? read(map) : undefined));

/**
 * Has an image's map made and kept, unless the run has one or another thread of the process
 * makes it: whether this call kept it. Two processes at one image at once may both scan it, to
 * the same bytes. `turns` at `at` is the image's word, shared by the process's threads and 0 as
 * it is mapped; `make` answers null for no code.
 *
 * @param {Pick<Reader, 'look' | 'put'>} reader @param {BodiesPlace} place
 * @param {(place: BodiesPlace) => Promise<Uint8Array | null>} make
 * @param {Int32Array} turns @param {number} at @returns {Promise<boolean>}
 */
export async function keepCodeMap(reader, place, make, turns, at){
    const name = codeMapName(place);
    if (Atomics.load(turns, at) !== 0 || reader.look(name) !== null
        || Atomics.compareExchange(turns, at, 0, 1) !== 0)
    {
        return false;
    }
    let kept = false;
    try
    {
        kept = reader.put(name, await make(place) ?? NONE, KEPT);
        return kept;
    }
    finally
    {
        if (!kept)
        {
            Atomics.store(turns, at, 0);
        }
    }
}
