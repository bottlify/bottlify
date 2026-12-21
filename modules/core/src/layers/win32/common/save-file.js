/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { replaceContents, truncateTo, writeAt } from '../kernel32/vfs.js';

/**
 * What a save asks of the volume.
 *
 * @typedef {import('../kernel32/vfs.js').Writer & {
 *     stat: (path: string) => { size?: number } | null | undefined,
 *     open: (path: string, mode: any) => any,
 *     truncate: (node: any, size: number) => void,
 *     close: (node: any) => void, remove: (path: string) => unknown }} SaveVolume
 */

/**
 * The file `path` names made to hold `bytes` alone, as a library saves a
 * settings file, a link or a hive: null where it would not open, false on a
 * full disk, which leaves a file that was there as it was and makes none.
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
    try
    {
        saved = replaceContents(files, node, bytes, previous?.size ?? 0).complete;
    }
    catch (e){
        if (/** @type {any} */ (e)?.code !== 'BLOCK_MISS')
        {
            throw e;
        }
        // Writing over a file not fetched yet would wait for its old bytes
        // only to replace them: cut to nothing, it needs none of them, though
        // a disk full at that moment then leaves it empty.
        saved = truncateTo(files, node, 0) && writeAt(files, node, 0, bytes) === bytes.length;
    }
    finally
    {
        files.close(node);
        if (!saved && !previous)
        {
            files.remove(path);
        }
    }
    return saved;
}
