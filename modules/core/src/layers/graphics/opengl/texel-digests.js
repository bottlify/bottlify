/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Digests of the texels a program hands OpenGL, for a run's report: two runs, or the two sides
 * of a recording, that were given different data differ here, which puts a corrupt texture on the
 * side that produced it, not on the side that drew it. Every byte is looked at, a millisecond a
 * megabyte on the thread the upload holds, so nothing is digested but in a run that asks
 * (`device.digestTexels`), and a production bundle has none of it.
 */

import { GuestSpan } from '../internal/guest-span.js';
import { FNV_OFFSET, fnv1a } from '../../../system/hash.js';

/** @typedef {import('../internal/guest-span.js').ByteSource} ByteSource */

let asked = false;
/** From here on this thread's uploads are digested. */
export function askDigests(){
    asked = import.meta.BOTTLIFY_DIAGNOSTICS !== false;
}

/** Of every compressed block handed over, in order. */
export const compressedDigest = { count: 0, bytes: 0, hash: FNV_OFFSET };

/**
 * Each of those uploads in order, up to `DIGESTS_KEPT`: `level:widthxheight@address:hash`,
 * so the first that differs between two sides names its level and where it was read.
 * @type {string[]}
 */
export const compressedDigests = [];

/**
 * The same for the program's bytes of every uncompressed image it hands over - an
 * upload, a sub-image, pixels drawn - in order: `widthxheight@address:hash` of the rows
 * read, as each side reads them.
 * @type {string[]}
 */
export const pixelDigests = [];

/**
 * The same for the uncompressed images as made, one entry an upload in order --
 * `target:level:widthxheight:hash`: the images a program computes for itself (a normalisation
 * cube, a lookup table) are among them, and one that differs between two engines names itself.
 * @type {string[]}
 */
export const imageDigests = [];

/** When each of `imageDigests` was uploaded, in epoch ms, as the harness times presents. @type {number[]} */
export const imageTimes = [];

/**
 * The texels of chosen uploads, by their index in `imageDigests`: which ones
 * a run asked for, and those it got. A digest says two images differ; this
 * is what shows how.
 * @type {{ at: Set<number>,
 *     images: { index: number, width: number, height: number, texels: Uint8Array }[] }}
 */
export const keptImages = { at: new Set(), images: [] };

/** How many uploads the lists of digests keep. */
const DIGESTS_KEPT = 20000;

/** @param {number} hash @param {number} offset @param {Uint8Array} bytes */
const digestPart = (hash, offset, bytes)=>fnv1a(bytes, hash);

/** @param {ByteSource} bytes @param {number} [seed] */
const hashBytes = (bytes, seed = FNV_OFFSET)=>bytes instanceof GuestSpan
    ? bytes.guest.foldBytes(bytes.address, bytes.length, digestPart, seed) : fnv1a(bytes, seed);

/** Where the program's bytes were read from. @param {number | Uint8Array | object | null} pixels */
const placeOf = pixels=>(typeof pixels === 'number' ? (pixels >>> 0).toString(16) : '-');

/**
 * The program's rows of an image as read, digested into `pixelDigests`.
 *
 * @param {{ rowOf: (y: number) => ByteSource }} rows @param {number} count  rows read
 * @param {number} width @param {number} height @param {number | Uint8Array} pixels
 */
export function digestRows(rows, count, width, height, pixels){
    if (import.meta.BOTTLIFY_DIAGNOSTICS === false || !asked || pixelDigests.length >= DIGESTS_KEPT)
    {
        return;
    }
    let hash = FNV_OFFSET;
    for (let y = 0; y < count; y++)
    {
        hash = hashBytes(rows.rowOf(y), hash);
    }
    pixelDigests.push(`${width}x${height}@${placeOf(pixels)}:${hash.toString(16)}`);
}

/**
 * An uncompressed image as made, digested into `imageDigests`, and kept where it was asked for.
 *
 * @param {Uint8Array} texels @param {number} target @param {number} level
 * @param {number} width @param {number} height @param {number} [depth]
 */
export function digestImage(texels, target, level, width, height, depth){
    if (import.meta.BOTTLIFY_DIAGNOSTICS === false || !asked || imageDigests.length >= DIGESTS_KEPT)
    {
        return;
    }
    if (keptImages.at.has(imageDigests.length))
    {
        keptImages.images.push({ index: imageDigests.length, width, height,
            texels: texels.slice() });
    }
    imageDigests.push(`${target.toString(16)}:${level}:${width}x${height}${
        depth === undefined ? '' : `x${depth}`}:${hashBytes(texels).toString(16)}`);
    imageTimes.push(Math.round(performance.timeOrigin + performance.now()));
}

/**
 * A level's compressed blocks, digested into `compressedDigest` and `compressedDigests`.
 *
 * @param {ByteSource} bytes @param {number} level @param {number} width @param {number} height
 * @param {number | Uint8Array | null} data  where they were read from
 */
export function digestBlocks(bytes, level, width, height, data){
    if (import.meta.BOTTLIFY_DIAGNOSTICS === false || !asked)
    {
        return;
    }
    compressedDigest.hash = hashBytes(bytes, compressedDigest.hash);
    compressedDigest.count++;
    compressedDigest.bytes += bytes.length;
    if (compressedDigests.length < DIGESTS_KEPT)
    {
        compressedDigests.push(`${level}:${width}x${height}@${placeOf(data)}:${
            hashBytes(bytes).toString(16)}`);
    }
}
