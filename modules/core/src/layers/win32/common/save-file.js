/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { truncateTo, writeAndClose, writeAt } from '../kernel32/vfs.js';

/**
 * @typedef {import('../kernel32/vfs.js').Writer & {
 *     stat: (path: string) => { size?: number, attributes?: number } | null | undefined,
 *     open: (path: string, mode: any) => any, close: (node: any) => void,
 *     truncate: (node: any, size: number) => void, remove: (path: string) => boolean,
 *     rename: (from: string, to: string) => boolean,
 *     setAttributes?: (path: string, attributes: number) => unknown,
 * }} SaveVolume  What a save asks of the volume.
 */

/**
 * An open file of `size` bytes made to hold `bytes` alone. What it grows by is
 * written first, the one part that needs room: refused, or taken in part, it
 * is cut off again and the old bytes were never touched.
 *
 * @param {SaveVolume} files @param {any} node @param {Uint8Array} bytes @param {number} size
 */
function overwrite(files, node, bytes, size){
    const tail = bytes.subarray(size);
    const head = bytes.subarray(0, size);
    if ((tail.length > 0 && writeAt(files, node, size, tail) !== tail.length)
        || (head.length > 0 && writeAt(files, node, 0, head) !== head.length))
    {
        truncateTo(files, node, size);
        return false;
    }
    return bytes.length >= size || truncateTo(files, node, bytes.length);
}

/** A name beside `path` that no file has. @param {SaveVolume} files @param {string} path */
function freeBeside(files, path){
    let step = 0;
    while (files.stat(`${path}.~${step}`))
    {
        step++;
    }
    return `${path}.~${step}`;
}

/**
 * The new file made whole beside the old and moved into its place, which needs
 * no room: null where the volume will not move it or let the old one go. That
 * goes only once the new one has moved once, and then nothing removes the new.
 *
 * @param {SaveVolume} files @param {string} path @param {Uint8Array} bytes
 * @param {number | undefined} attributes
 * @returns {boolean | null}
 */
function putInPlace(files, path, bytes, attributes){
    let beside = freeBeside(files, path);
    const node = files.open(beside, { write: true, create: true });
    if (!node)
    {
        return null;
    }
    const complete = writeAndClose(files, node, bytes);
    const moved = freeBeside(files, path);
    const moves = complete && files.rename(beside, moved);
    beside = moves ? moved : beside;
    if (!moves || !files.remove(path))
    {
        files.remove(beside);
        return complete ? null : false;
    }
    if (!files.rename(beside, path))
    {
        throw new Error(`${path}: the volume would not move its new bytes there, what was saved`
            + ` is kept at ${beside}`);
    }
    if (attributes !== undefined)
    {
        files.setAttributes?.(path, attributes);
    }
    return true;
}

/**
 * The file `path` names made to hold `bytes` alone, as a library saves a
 * settings file, a link or a hive: null where it would not open, false on a
 * full disk, a file that was there then whole as it was. Written over in
 * place, it keeps its number, links and attributes.
 *
 * @param {SaveVolume} files @param {string} path @param {Uint8Array} bytes
 * @param {{ read?: boolean, shareRead?: boolean, shareWrite?: boolean }} [mode]
 * @returns {boolean | null}
 */
export function saveFile(files, path, bytes, mode = {}){
    const previous = files.stat(path);
    const node = files.open(path, { write: true, create: true, ...mode });
    if (!node)
    {
        return null;
    }
    let saved = false;
    let absent = false;
    try
    {
        saved = overwrite(files, node, bytes, previous?.size ?? 0);
    }
    catch (e){
        // What of a file is not fetched yet is brought in before it is written over, and the
        // copy would wait for its bytes, which a save has no use for.
        absent = /** @type {any} */ (e)?.code === 'BLOCK_MISS';
        if (!absent)
        {
            throw e;
        }
    }
    finally
    {
        files.close(node);
        if (!saved && !previous)
        {
            files.remove(path);
        }
    }
    return absent ? putInPlace(files, path, bytes, previous?.attributes) : saved;
}
