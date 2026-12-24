/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { signed } from '../../../system/signature.js';

/**
 * A drop's HDROP: the global block WM_DROPFILES hands a window, a DROPFILES
 * header then the dropped paths, each ended by a NUL and the list by one
 * more, in the ANSI page or UTF-16 as the header's fWide says. The block is
 * whoever made it -- a program can post its own -- so it is read through
 * kernel32's GlobalLock as the program reads it, never kept.
 */

/** DROPFILES: where the list starts, the drop point, whether it fell outside the client area, its width. */
const DROPFILES = Object.freeze({ pFiles: 0, x: 4, y: 8, fNC: 12, fWide: 16 });

/** DragQueryFile's index that asks how many files there are. */
const COUNT_FILES = 0xffffffff;

/** The most a list is read through, which no list of paths comes near. */
const MOST_LIST = 0x10000;

/**
 * @typedef {Object} DropHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(spec: any, args: number[]) => any} [callExport]  An export called as a program
 *           calls it, its answer read by its signature (the bridge's); given with `library`.
 * @property {(library: string) => Record<string, { handler: (args: number[]) => any }>
 *     | undefined} [library]
 */

/**
 * @param {Uint8Array} bytes @param {boolean} wide
 * @returns {string[]} the paths of a list, to its empty one
 */
export function dropPaths(bytes, wide){
    const unit = wide ? 2 : 1;
    /** @type {string[]} */
    const paths = [];
    let text = '';
    for (let at = 0; at + unit <= bytes.length; at += unit)
    {
        const code = wide ? bytes[at] | bytes[at + 1] << 8 : bytes[at];
        if (code !== 0)
        {
            text += String.fromCharCode(code);
            continue;
        }
        if (text === '')
        {
            break;
        }
        paths.push(text);
        text = '';
    }
    return paths;
}

/**
 * @param {DropHost} host
 * @param {(bytes: Uint8Array) => string} decode  The ANSI page.
 * @param {(text: string) => Uint8Array} encode   The ANSI page, no terminator.
 */
export function createDropFunctions(host, decode, encode){
    const { guest } = host;
    /** @param {string} name @param {number[]} args */
    const kernel32 = async(name, args)=>{
        const target = host.library?.('KERNEL32.dll')?.[name];
        return target ? /** @type {number} */ (await host.callExport?.(target, args)) : 0;
    };

    /**
     * What a drop holds, read under the program's own lock; null for a
     * handle that is no block.
     *
     * @param {number} drop
     */
    const readDrop = async drop=>{
        const at = await kernel32('GlobalLock', [drop]);
        if (at === 0)
        {
            return null;
        }
        try
        {
            const wide = guest.u32(at + DROPFILES.fWide) !== 0;
            const size = await kernel32('GlobalSize', [drop]);
            const start = guest.u32(at + DROPFILES.pFiles);
            const length = Math.max(0, Math.min(size || MOST_LIST, MOST_LIST) - start);
            const unit = wide ? 2 : 1;
            const paths = [];
            for (let offset = 0; offset + unit <= length;)
            {
                const from = at + start + offset;
                const count = guest.stringByteLength(from, wide, length - offset);
                if (!count || offset + count + unit > length)
                {
                    break;
                }
                paths.push(wide ? guest.text(from, true, count, true)
                    : guest.foldBytes(from, count, (value, relative, part)=>value + decode(part),
                        ''));
                offset += count + unit;
            }
            return {
                paths,
                x: guest.i32(at + DROPFILES.x),
                y: guest.i32(at + DROPFILES.y),
                client: guest.u32(at + DROPFILES.fNC) === 0,
            };
        }
        finally
        {
            await kernel32('GlobalUnlock', [drop]);
        }
    };

    /**
     * DragQueryFile for either width: the count for 0xFFFFFFFF, the path's
     * length for no buffer, else the path cut to the buffer with its
     * terminator and the characters copied (Wine's shellole drop test).
     *
     * @param {boolean} wide
     */
    const dragQueryFile = wide=>({
        /** @param {number[]} args */
        handler: async([drop, index, buffer, room])=>{
            const read = await readDrop(drop);
            if (read === null)
            {
                return 0;
            }
            if (index === COUNT_FILES)
            {
                return read.paths.length;
            }
            const path = read.paths[index];
            if (path === undefined)
            {
                return 0;
            }
            if (buffer === 0 || room === 0)
            {
                return wide ? path.length : encode(path).length;
            }
            const cut = path.slice(0, room - 1);
            if (wide)
            {
                guest.writeWide(buffer, cut);
                return cut.length;
            }
            const bytes = encode(cut);
            guest.setBytes(buffer, Uint8Array.of(...bytes, 0));
            return bytes.length;
        },
    });

    return {
        DragQueryFileA: signed(
            'UINT DragQueryFileA(HDROP hDrop, UINT iFile, LPSTR lpszFile, UINT cch)',
            dragQueryFile(false)),
        DragQueryFileW: signed(
            'UINT DragQueryFileW(HDROP hDrop, UINT iFile, LPWSTR lpszFile, UINT cch)',
            dragQueryFile(true)),

        /**
         * Where the drop fell, in the window's client coordinates; TRUE when
         * that was inside the client area.
         */
        DragQueryPoint: {
            sig: 'BOOL DragQueryPoint(HDROP hDrop, POINT *ppt)',
            /** @param {number[]} args */
            handler: async([drop, point])=>{
                const read = await readDrop(drop);
                if (read === null)
                {
                    return 0;
                }
                if (point !== 0)
                {
                    const bytes = new Uint8Array(8);
                    const view = new DataView(bytes.buffer);
                    view.setInt32(0, read.x, true);
                    view.setInt32(4, read.y, true);
                    guest.setBytes(point, bytes);
                }
                return read.client ? 1 : 0;
            },
        },

        /** The block freed. */
        DragFinish: {
            sig: 'void DragFinish(HDROP hDrop)',
            /** @param {number[]} args */
            handler: async([drop])=>{
                await kernel32('GlobalFree', [drop]);
                return 0;
            },
        },
    };
}
