/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** WIN32_FIND_DATA in either form, of a volume's entry: what the shell hands of an item. */

import { bufferPort } from '../../../system/port.js';
import { struct } from '../../../system/layout.js';
import { fileAttributes, msToFileTime } from '../kernel32/filetime.js';

/** Its FILETIMEs are dwords in pairs, so nothing in it is on an eight-byte boundary. */
export const WIN32_FIND_DATA = struct([['dwFileAttributes', 'u32'], ['ftCreationTime', 'u32', 2],
    ['ftLastAccessTime', 'u32', 2], ['ftLastWriteTime', 'u32', 2], ['nFileSizeHigh', 'u32'],
    ['nFileSizeLow', 'u32'], ['dwReserved0', 'u32'], ['dwReserved1', 'u32'],
    ['cFileName', 'tchar', 260], ['cAlternateFileName', 'tchar', 14]]);

/**
 * The structure of the item a path ends in: its attributes, the write time as all three times,
 * its size and its name, no short name. With no entry the name alone, as Windows leaves it.
 *
 * @param {string} path
 * @param {{ isDirectory?: boolean, size?: number, modified?: number } | null} entry
 * @param {import('./text.js').Text} text
 * @returns {Uint8Array}
 */
export function findDataBytes(path, entry, text){
    const layout = WIN32_FIND_DATA.at(4, text.unit);
    const bytes = new Uint8Array(layout.SIZE);
    if (entry)
    {
        const port = bufferPort(bytes);
        const time = entry.modified === undefined ? 0n : msToFileTime(entry.modified);
        const size = entry.isDirectory ? 0 : entry.size ?? 0;
        port.set32(layout.dwFileAttributes, fileAttributes(/** @type {any} */ (entry)));
        port.set64(layout.ftCreationTime, time);
        port.set64(layout.ftLastAccessTime, time);
        port.set64(layout.ftLastWriteTime, time);
        port.set32(layout.nFileSizeHigh, Math.floor(size / 2 ** 32));
        port.set32(layout.nFileSizeLow, size >>> 0);
    }
    bytes.set(text.field(path.replace(/\\+$/, '').split('\\').pop() ?? '', 260),
        layout.cFileName);
    return bytes;
}
