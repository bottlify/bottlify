/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * lz32 — the expansion library, as an installer uses it: open a source that
 * may be compressed, open a destination, copy the one into the other.
 *
 * A handle here is a small integer of this library's own, never a kernel
 * handle: the documented calls take and return `INT`, a program passes them
 * only back to this library, and LZClose is what releases them. A handle
 * keeps a name; its file is read when it is copied, into the program's heap
 * as Windows' LZ state is, and let go once written.
 */

import { HEADER_SIZE, expand, expandedName, readHeader } from './expand.js';
import { encodeAnsi } from '../kernel32/locale.js';
import { NO_ROOM, withFile } from '../kernel32/vfs.js';

/**
 * How far a name a program hands these is read: whole, as Windows reads it, up to
 * the 32 767 characters a path may have. A name cut shorter names another file.
 */
const WHOLE_NAME = 32767;

/** wStyle bits OpenFile understands and this library acts on. */
const OF_WRITE = 0x0001;
const OF_READWRITE = 0x0002;
const OF_CREATE = 0x1000;
const OF_EXIST = 0x4000;
const OF_DELETE = 0x0200;

/** The answers below zero. */
const LZERROR_BADINHANDLE = -1;
const LZERROR_BADOUTHANDLE = -2;
const LZERROR_READ = -3;
const LZERROR_WRITE = -4;
/** No room in the heap for the file or its expansion. */
const LZERROR_GLOBALLOC = -5;

/** OFSTRUCT: the size byte, and where the path goes. */
const OFSTRUCT_SIZE = 136;
const OFSTRUCT_PATH = 8;
const OFSTRUCT_PATH_LENGTH = 128;

/**
 * @typedef {Object} LzHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {any} files  The volume, as `vfs.js` speaks it.
 * @property {import('../kernel32/vfs.js').ProgramMemory['heap']} heap  Where a
 *     source and its expansion are put while copied.
 */

/**
 * @typedef {Object} LzFile
 * @property {string} path
 * @property {boolean} source  Opened for reading; a destination is only ever written.
 * @property {boolean} writable
 */

/**
 * @param {LzHost} host
 */
export function createLzFunctions(host){
    const { files } = host;

    /** @type {Map<number, LzFile>} */
    const open = new Map();
    let next = 1;

    /** @param {string} path */
    const exists = path=>{
        const entry = files.stat(path);
        const node = entry?.exists && !entry.isDirectory ? files.open(path, { read: true }) : null;
        if (node)
        {
            files.close(node);
        }
        return node !== null;
    };

    /**
     * The source's bytes expanded into `to`: the count written, or an error.
     *
     * @param {string} path @param {string} to
     * @returns {number | Promise<number>}
     */
    const copy = (path, to)=>{
        /** @param {Uint8Array} bytes */
        const written = bytes=>{
            const header = readHeader(bytes);
            if (!header)
            {
                return store(to, bytes) ? bytes.length : LZERROR_WRITE;
            }
            const out = host.heap.allocate(header.length);
            if (out === 0)
            {
                return LZERROR_GLOBALLOC;
            }
            try
            {
                const expanded = expand(bytes, host.guest.view(out, header.length));
                return store(to, expanded) ? expanded.length : LZERROR_WRITE;
            }
            finally
            {
                host.heap.free(out);
            }
        };
        /** @param {number | null | typeof NO_ROOM} count */
        const answer = count=>(count === null ? LZERROR_READ
            : count === NO_ROOM ? LZERROR_GLOBALLOC : count) >>> 0;
        const count = withFile(files, host, path, written);
        return count instanceof Promise ? count.then(answer) : answer(count);
    };

    /** @param {string} path @param {Uint8Array} bytes */
    const store = (path, bytes)=>{
        const node = files.open(path, { read: true, write: true, create: true, truncate: true });
        if (!node)
        {
            return false;
        }
        files.write(node, 0, bytes);
        files.close(node);
        return true;
    };

    /** @param {number} address @param {string} path */
    const writeOfStruct = (address, path)=>{
        const bytes = new Uint8Array(OFSTRUCT_SIZE);
        bytes[0] = OFSTRUCT_SIZE;
        bytes.set(encodeAnsi(path.slice(0, OFSTRUCT_PATH_LENGTH - 1)), OFSTRUCT_PATH);
        host.guest.setBytes(address, bytes);
    };

    /**
     * LZOpenFile's work once the name is read, whichever width it came in.
     * @param {string} asked @param {number} reopen @param {number} style
     */
    const openFile = (asked, reopen, style)=>{
        const mode = style & 0xffff;
        if ((mode & OF_DELETE) !== 0)
        {
            return files.remove(asked) ? 1 : LZERROR_BADINHANDLE;
        }
        if ((mode & OF_CREATE) !== 0)
        {
            if (!store(asked, new Uint8Array(0)))
            {
                return LZERROR_BADOUTHANDLE;
            }
            const handle = next++;
            open.set(handle, { path: asked, source: false, writable: true });
            writeOfStruct(reopen >>> 0, asked);
            return handle;
        }
        let path = asked;
        if (!exists(path) && asked.length > 0)
        {
            path = `${asked.slice(0, -1)}_`;
        }
        if (!exists(path))
        {
            return LZERROR_BADINHANDLE;
        }
        if ((mode & OF_EXIST) !== 0)
        {
            writeOfStruct(reopen >>> 0, path);
            return 1;
        }
        const handle = next++;
        open.set(handle, {
            path,
            source: true,
            writable: (mode & (OF_WRITE | OF_READWRITE)) !== 0,
        });
        writeOfStruct(reopen >>> 0, path);
        return handle;
    };

    return {
        /**
         * Opened for reading, the file is read whole and expanded when it
         * carries the compressed signature. A name that is not there is tried
         * with its last character replaced by an underscore, which is how a
         * program asking for `SETUP.DLL` finds the `SETUP.DL_` it shipped.
         */
        LZOpenFileA: {
            sig: 'INT LZOpenFileA(LPSTR lpFileName, LPOFSTRUCT lpReOpenBuf, WORD wStyle)',
            /** @param {number[]} args */
            handler: ([name, reopen, style])=>openFile(host.guest.cstr(name,
                WHOLE_NAME),
            reopen, style),
        },

        /**
         * LZOpenFileA for a UTF-16 name; the OFSTRUCT's path stays ANSI, as
         * the structure has no wide form.
         */
        LZOpenFileW: {
            sig: 'INT LZOpenFileW(LPWSTR lpFileName, LPOFSTRUCT lpReOpenBuf, WORD wStyle)',
            /** @param {number[]} args */
            handler: ([name, reopen, style])=>openFile(
                host.guest.wstr(name, WHOLE_NAME * 2), reopen, style),
        },

        /**
         * The expanded bytes of the source become the whole of the
         * destination; the answer is how many there were.
         */
        LZCopy: {
            sig: 'LONG LZCopy(INT hfSource, INT hfDest)',
            /** @param {number[]} args */
            handler: ([source, destination])=>{
                const from = open.get(source | 0);
                const to = open.get(destination | 0);
                if (!from)
                {
                    return LZERROR_BADINHANDLE >>> 0;
                }
                if (!to || !to.writable)
                {
                    return LZERROR_BADOUTHANDLE >>> 0;
                }
                return from.source ? copy(from.path, to.path) : LZERROR_READ >>> 0;
            },
        },

        LZClose: {
            sig: 'void LZClose(INT hFile)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                open.delete(handle | 0);
                return 0;
            },
        },

        /**
         * The name the compressor took, from the character it kept in the
         * header; a file that is not compressed is its own answer.
         */
        GetExpandedNameA: {
            sig: 'INT GetExpandedNameA(LPSTR lpszSource, LPSTR lpszBuffer)',
            /** @param {number[]} args */
            handler: ([name, buffer])=>{
                const asked = host.guest.cstr(name, WHOLE_NAME);
                if (!exists(asked))
                {
                    return LZERROR_BADINHANDLE >>> 0;
                }
                /** @param {ReturnType<typeof readHeader> | typeof NO_ROOM} header */
                const named = header=>{
                    if (header === NO_ROOM)
                    {
                        return LZERROR_GLOBALLOC >>> 0;
                    }
                    host.guest.writeAnsi(buffer, expandedName(asked, header));
                    return 1;
                };
                const header = withFile(files, host, asked, readHeader, HEADER_SIZE);
                return header instanceof Promise ? header.then(named) : named(header);
            },
        },
    };
}
