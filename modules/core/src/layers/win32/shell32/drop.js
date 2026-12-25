/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { wholeAddress } from '../common/pointers.js';
import { paired } from '../common/text.js';
import { asCaller } from '../after-wait.js';

/** @typedef {import('../common/text.js').PairedHandler} PairedHandler */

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
 * @property {() => any} [callerThread]  With `answering`, the bridge's: `afterWait`'s.
 * @property {<T>(thread: any, work: () => T) => T} [answering]
 * @property {import('../common/guest.js').Guest} guest
 * @property {(library: string) => Record<string, { handler: (args: number[]) => any }>
 *     | undefined} [library]
 */

/** @typedef {import('../common/text.js').Text} Text */

/** @param {DropHost} host */
export function createDropFunctions(host){
    const { guest } = host;
    /** @param {ReturnType<typeof asCaller>} as @param {string} name @param {number[]} args */
    const kernel32 = async(as, name, args)=>{
        const target = host.library?.('KERNEL32.dll')?.[name];
        return target ? wholeAddress(/** @type {number} */ (await as(
            ()=>target.handler(args)))) : 0;
    };

    /**
     * What a drop holds, read under the program's own lock; null for a
     * handle that is no block.
     *
     * @param {number} drop
     */
    const readDrop = async drop=>{
        const as = asCaller(host);
        const at = await kernel32(as, 'GlobalLock', [drop]);
        if (at === 0)
        {
            return null;
        }
        try
        {
            const text = guest.u32(at + DROPFILES.fWide) !== 0 ? guest.W : guest.A;
            const size = await kernel32(as, 'GlobalSize', [drop]);
            const start = guest.u32(at + DROPFILES.pFiles);
            const length = Math.max(0, Math.min(size || MOST_LIST, MOST_LIST) - start);
            const units = Math.floor(length / text.unit);
            const paths = [];
            for (let read = 0; read < units;)
            {
                const from = at + start + read * text.unit;
                const count = text.span(from, units - read);
                if (!count || read + count >= units)
                {
                    break;
                }
                paths.push(text.counted(from, count));
                read += count + 1;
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
            await kernel32(as, 'GlobalUnlock', [drop]);
        }
    };

    /**
     * DragQueryFile for either width: the count for 0xFFFFFFFF, the path's
     * length for no buffer, else the path cut to the buffer with its
     * terminator and the characters copied (Wine's shellole drop test).
     *
     * @param {number[]} args @param {Text} text
     */
    const dragQueryFile = async([drop, index, buffer, room], text)=>{
        const read = await readDrop(drop);
        if (read === null)
        {
            return 0;
        }
        if ((index >>> 0) === COUNT_FILES)
        {
            return read.paths.length;
        }
        const path = read.paths[index >>> 0];
        if (path === undefined)
        {
            return 0;
        }
        return wholeAddress(buffer) === 0 || (room >>> 0) === 0 ? text.length(path)
            : text.write(buffer, path, room >>> 0);
    };

    return paired(guest, {
        DragQueryFile: {
            text: true,
            bare: 'A',
            sig: 'UINT DragQueryFile(HDROP hDrop, UINT iFile, LPTSTR lpszFile, UINT cch)',
            handler: dragQueryFile,
        },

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
                if (wholeAddress(point) !== 0)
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
                await kernel32(asCaller(host), 'GlobalFree', [drop]);
                return 0;
            },
        },
    });
}
