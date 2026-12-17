/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * cabinet.dll: the File Decompression Interface, how a setup unpacks a
 * cabinet it carries, and beside it the File Compression Interface (fci.js),
 * how a program makes one.
 *
 * The program supplies every service the library needs -- memory, and the
 * opening, reading, writing, seeking in and closing of files, all as
 * callbacks of its own -- and a notification callback that is told of each
 * file the cabinet holds and answers with a handle to write it to, or none
 * to skip it. The library only knows the cabinet's format, so a cabinet is
 * read through the program's callbacks wherever it lies, a file at a time as
 * the folder it is in decodes, and nothing is held that the next block does
 * not need.
 *
 * Every callback is C calling convention, and so are the entry points.
 */

import { NoRoom } from '@bottlify/cellar';
import { GuestSpan } from '../../../system/byte-source.js';
import { ByteRange, roomDenied } from '../../../system/byte-range.js';
import { CabinetError, COMPRESSION } from './cabinet.js';
import { extractCabinet, readCabinetHead } from './stream.js';
import { createFciFunctions } from './fci.js';
import { ERF, FDICABINETINFO, FDINOTIFICATION } from './structs.js';
import { windowsVersion } from '../kernel32/versions.js';

const E_INVALIDARG = 0x80070057 | 0;
/** DLLVERSIONINFO's dwPlatformID for the NT line. */
const DLLVER_PLATFORM_NT = 2;

/**
 * How far a name a program hands these is read: whole, as Windows reads it, up to
 * the 32 767 characters a path may have. A name cut shorter names another file.
 */
const WHOLE_NAME = 32767;

/** FDICopy's notifications. */
const fdintCABINET_INFO = 0;
const fdintPARTIAL_FILE = 1;
const fdintCOPY_FILE = 2;
const fdintCLOSE_FILE_INFO = 3;
const fdintNEXT_CABINET = 4;
const fdintENUMERATE = 5;

/** FDIERROR values an ERF's erfOper carries. */
const FDIERROR = Object.freeze({
    NONE: 0, CABINET_NOT_FOUND: 1, NOT_A_CABINET: 2, UNKNOWN_CABINET_VERSION: 3,
    CORRUPT_CABINET: 4, ALLOC_FAIL: 5, BAD_COMPR_TYPE: 6, MDI_FAIL: 7, TARGET_FILE: 8,
    RESERVE_MISMATCH: 9, WRONG_CABINET: 10, USER_ABORT: 11,
});

/** A file whose name is UTF-8 says so in its attributes. */
const A_NAME_IS_UTF = 0x80;

/** Thrown when the program's write callback does not take what it is given. */
class TargetError extends Error {}

/** _O_RDONLY | _O_BINARY: how the program is asked to open the cabinet. */
const O_RDONLY_BINARY = 0x8000;
const SEEK_SET = 0;


/** How much of the cabinet is read from the program in one callback. */
const READ_CHUNK = 64 * 1024;

/**
 * @typedef {Object} CabinetHost
 * @property {import('../common/guest.js').Guest} guest  the process's memory, at its width
 * @property {(bytes: number) => number} allocate
 * @property {(address: number) => void} free
 * @property {(entry: number, args: number[], thread?: any) => number | Promise<number>} call
 * @property {() => any} callerThread
 * @property {(code: number) => void} [setLastError]
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {import('../kernel32/versions.js').WindowsVersion} [windows]  The Windows the
 *     machine is, whose build the library is.
 */

/**
 * @typedef {Object} Context
 * @property {number} alloc @property {number} free @property {number} open
 * @property {number} read @property {number} write @property {number} close
 * @property {number} seek @property {number} erf
 */

/**
 * @param {CabinetHost} host
 */
export function createCabinetFunctions(host){
    /** @type {Map<number, Context>} */
    const contexts = new Map();
    let next = 0x0fd10001;

    const { guest } = host;
    const N = FDINOTIFICATION.at(guest.pointerSize);

    /**
     * The ERF the program gave: what went wrong, for it to read.
     *
     * @param {Context} context @param {number} code
     */
    const fail = (context, code)=>{
        if (context.erf !== 0)
        {
            guest.set32(context.erf + ERF.erfOper, code);
            guest.set32(context.erf + ERF.erfType, 0);
            guest.set32(context.erf + ERF.fError, code === FDIERROR.NONE ? 0 : 1);
        }
        return 0;
    };

    /** @param {string} kind */
    const errorOf = kind=>(kind === 'unsupported' ? FDIERROR.UNKNOWN_CABINET_VERSION
        : FDIERROR.CORRUPT_CABINET);

    /** @param {number} size */
    const allocate = size=>{
        const at = host.allocate(size);
        if (!at)
        {
            throw new NoRoom('cabinet', size, 'nothing');
        }
        return at;
    };

    /**
     * A cabinet read through the program's own callbacks.
     *
     * @param {Context} context @param {number} file  The program's handle.
     * @param {any} thread
     * @returns {Promise<import('./stream.js').ByteSource>}
     */
    const sourceOver = async(context, file, thread)=>{
        const end = Number(await host.call(context.seek, [file, 0, 2], thread) | 0);
        const scratch = new ByteRange(guest.run);
        let buffer = 0;
        let capacity = 0;
        let first = 0;
        let filled = 0;
        let address = 0;
        // Hold addresses across callbacks. A codec borrows only the current record.
        /** @type {import('./stream.js').ReadWindow} */
        const window = {
            length: 0,
            span: (start, stop)=>new GuestSpan(guest, address + start, stop - start),
            subarray(start, stop){
                const length = stop - start;
                const direct = guest.contiguous(address + start, length);
                if (direct)
                {
                    return direct;
                }
                scratch.reserve(length);
                const into = scratch.bytes.subarray(0, length);
                guest.snapshot(address + start, length, into);
                return into;
            },
        };
        return {
            // Leave room for the first 32 KiB CFDATA and its header to
            // finish in the same allocation as the directory.
            head: READ_CHUNK / 2,
            batch: READ_CHUNK,
            // A seek that failed -- a handle that is no file -- leaves
            // nothing to read, and so no cabinet; the error is the callback's.
            size: Math.max(end, 0),
            read: async(offset, length, minimum = length)=>{
                // Read-ahead in the directory or previous block is still
                // valid. Keep it even when the directory outgrows this block.
                const delta = offset - first;
                const kept = delta >= 0 && delta < filled ? Math.min(filled - delta, length) : 0;
                if (kept >= minimum)
                {
                    address = buffer + delta;
                    window.length = kept;
                    return window;
                }
                const prior = buffer;
                if (length > capacity)
                {
                    const size = Math.max(length, Math.min(end, READ_CHUNK));
                    buffer = allocate(size);
                    capacity = size;
                }
                const append = kept && buffer === prior && delta + length <= capacity;
                address = append ? buffer + delta : buffer;
                try
                {
                    if (kept && address !== prior + delta)
                    {
                        guest.copy(address, prior + delta, kept);
                    }
                }
                finally
                {
                    if (prior && prior !== buffer)
                    {
                        host.free(prior);
                    }
                }
                let done = kept;
                while (done < length)
                {
                    const place = Number(await host.call(context.seek,
                        [file, offset + done, SEEK_SET], thread) | 0);
                    if (place !== offset + done)
                    {
                        break;
                    }
                    const want = Math.min(READ_CHUNK, length - done);
                    const got = (await host.call(context.read,
                        [file, address + done, want], thread)) >>> 0;
                    if (got === 0 || got > want)
                    {
                        break;
                    }
                    done += got;
                }
                if (!append)
                {
                    first = offset;
                }
                filled = offset - first + done;
                window.length = done;
                return window;
            },
            release: ()=>{
                scratch.dispose();
                if (buffer)
                {
                    host.free(buffer);
                }
            },
        };
    };

    return {
        ...createFciFunctions(host),

        /**
         * The library is the system's, at the machine's own version and build,
         * on the NT platform. The caller says which structure it passed by its
         * first field - DLLVERSIONINFO, 20 bytes, or DLLVERSIONINFO2, 32, which
         * adds flags and the version as one 64-bit number - and any other size
         * is refused. A setup engine (WiX's Burn) asks it of each library it
         * loads, for its log.
         */
        DllGetVersion: {
            sig: 'HRESULT DllGetVersion(DLLVERSIONINFO *pdvi)',
            /** @param {number[]} args */
            handler: ([info])=>{
                if (!info)
                {
                    return E_INVALIDARG;
                }
                const size = guest.u32(info);
                if (size !== 20 && size !== 32)
                {
                    return E_INVALIDARG;
                }
                const { major, minor, build } = host.windows ?? windowsVersion(null);
                const fields = new DataView(new ArrayBuffer(size - 4));
                fields.setUint32(0, major, true);
                fields.setUint32(4, minor, true);
                fields.setUint32(8, build, true);
                fields.setUint32(12, DLLVER_PLATFORM_NT, true);
                if (size === 32)
                {
                    // dwFlags 0, wReserved, then ullVersion: major, minor,
                    // build and QFE as four 16-bit words from the top.
                    fields.setUint16(20, 0, true);
                    fields.setUint16(22, build, true);
                    fields.setUint16(24, minor, true);
                    fields.setUint16(26, major, true);
                }
                guest.setBytes(info + 4, new Uint8Array(fields.buffer));
                return 0;
            },
        },

        FDICreate: {
            sig: 'HFDI FDICreate(PFNALLOC pfnalloc, PFNFREE pfnfree, PFNOPEN pfnopen, '
                + 'PFNREAD pfnread, PFNWRITE pfnwrite, PFNCLOSE pfnclose, PFNSEEK pfnseek, '
                + 'int cpuType, PERF perf)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([alloc, free, open, read, write, close, seek, , erf])=>{
                const context = { alloc, free, open, read, write, close, seek, erf };
                if ([alloc, free, open, read, write, close, seek].some(entry=>!entry))
                {
                    fail(context, FDIERROR.ALLOC_FAIL);
                    return 0;
                }
                fail(context, FDIERROR.NONE);
                const handle = next;
                next += 4;
                contexts.set(handle, context);
                return handle;
            },
        },

        FDIDestroy: {
            sig: 'BOOL FDIDestroy(HFDI hfdi)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([hfdi])=>(contexts.delete(hfdi >>> 0) ? 1 : 0),
        },

        FDIIsCabinet: {
            sig: 'BOOL FDIIsCabinet(HFDI hfdi, INT_PTR hf, PFDICABINETINFO pfdici)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: async([hfdi, file, info])=>{
                const context = contexts.get(hfdi >>> 0);
                if (!context)
                {
                    return 0;
                }
                const thread = host.callerThread();
                let source;
                try
                {
                    source = await sourceOver(context, file, thread);
                    const cabinet = await readCabinetHead(source);
                    if (info)
                    {
                        const C = FDICABINETINFO;
                        guest.fill(info, 0, C.SIZE);
                        guest.set32(info + C.cbCabinet, cabinet.size);
                        guest.set16(info + C.cFolders, cabinet.folders.length);
                        guest.set16(info + C.cFiles, cabinet.files.length);
                        guest.set16(info + C.setID, cabinet.setId);
                        guest.set16(info + C.iCabinet, cabinet.index);
                        guest.set32(info + C.fReserve, (cabinet.flags & 4) !== 0 ? 1 : 0);
                        guest.set32(info + C.hasprev, cabinet.previous !== null ? 1 : 0);
                        guest.set32(info + C.hasnext, cabinet.next !== null ? 1 : 0);
                    }
                    return 1;
                }
                catch (e){
                    // A probe never updates ERF. Its caller may have already
                    // returned from the frame that supplied that address.
                    if (roomDenied(e) || e instanceof CabinetError)
                    {
                        return 0;
                    }
                    throw e;
                }
                finally
                {
                    source?.release?.();
                }
            },
        },

        FDICopy: {
            sig: 'BOOL FDICopy(HFDI hfdi, char *pszCabinet, char *pszCabPath, int flags, '
                + 'PFNFDINOTIFY pfnfdin, PFNFDIDECRYPT pfnfdid, void *pvUser)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: async([hfdi, cabinetName, cabinetPath, , notify, , user])=>{
                const context = contexts.get(hfdi >>> 0);
                if (!context)
                {
                    return 0;
                }
                const thread = host.callerThread();
                const name = guest.cstr(cabinetName, WHOLE_NAME);
                const directory = guest.cstr(cabinetPath, WHOLE_NAME);
                /**
                 * The notification borrows its strings for this call. Place
                 * them after the native-width structure, including each NUL.
                 *
                 * @param {number} kind @param {string} label
                 * @param {(at: number) => void} fill @param {string} [nextDisk]
                 */
                const tell = async(kind, label, fill, nextDisk = '')=>{
                    const info = kind === fdintCABINET_INFO;
                    const size = N.SIZE + label.length + 1
                        + (info ? nextDisk.length + directory.length + 2 : 0);
                    const address = allocate(size);
                    try
                    {
                        guest.fill(address, 0, N.SIZE);
                        guest.setPtr(address + N.pv, user);
                        const text = address + N.SIZE;
                        guest.setPtr(address + N.psz1, text);
                        guest.writeAnsi(text, label);
                        if (info)
                        {
                            const disk = text + label.length + 1;
                            guest.setPtr(address + N.psz2, disk);
                            guest.writeAnsi(disk, nextDisk);
                            const path = disk + nextDisk.length + 1;
                            guest.setPtr(address + N.psz3, path);
                            guest.writeAnsi(path, directory);
                        }
                        fill(address);
                        return (await host.call(notify, [kind, address], thread)) | 0;
                    }
                    finally
                    {
                        host.free(address);
                    }
                };
                let file = -1;
                let source;
                let buffer = 0;
                try
                {
                    const path = allocate(directory.length + name.length + 1);
                    try
                    {
                        guest.writeAnsi(path, directory + name);
                        file = (await host.call(context.open, [path, O_RDONLY_BINARY, 0],
                            thread)) | 0;
                    }
                    finally
                    {
                        host.free(path);
                    }
                    if (file === -1)
                    {
                        return fail(context, FDIERROR.CABINET_NOT_FOUND);
                    }
                    source = await sourceOver(context, file, thread);
                    buffer = allocate(32768 + 8);
                    const cabinet = await readCabinetHead(source);
                    for (const folder of cabinet.folders)
                    {
                        const method = folder.compression & 0x0f;
                        if (method !== COMPRESSION.NONE && method !== COMPRESSION.MSZIP
                            && method !== COMPRESSION.LZX)
                        {
                            return fail(context, FDIERROR.BAD_COMPR_TYPE);
                        }
                    }
                    const info = await tell(fdintCABINET_INFO, cabinet.next ?? '', at=>{
                        guest.set16(at + N.setID, cabinet.setId);
                        guest.set16(at + N.iCabinet, cabinet.index);
                    }, cabinet.nextDisk ?? '');
                    if (info === -1)
                    {
                        return fail(context, FDIERROR.USER_ABORT);
                    }
                    let aborted = false;
                    /** @type {number} */
                    let failure = FDIERROR.NONE;
                    await extractCabinet(source, async entry=>{
                        if (aborted)
                        {
                            return null;
                        }
                        const text = entry.name;
                        const destination = await tell(fdintCOPY_FILE, text, at=>{
                            guest.set32(at + N.cb, entry.size);
                            guest.set16(at + N.date, entry.date);
                            guest.set16(at + N.time, entry.time);
                            guest.set16(at + N.attribs, entry.attributes & ~A_NAME_IS_UTF);
                            guest.set16(at + N.setID, cabinet.setId);
                            guest.set16(at + N.iCabinet, cabinet.index);
                            guest.set16(at + N.iFolder, entry.folder);
                        });
                        if (destination === -1)
                        {
                            aborted = true;
                            failure = FDIERROR.USER_ABORT;
                            return null;
                        }
                        if (destination === 0)
                        {
                            return null;
                        }
                        /** @param {number} offset @param {GuestSpan | Uint8Array} bytes */
                        const write = async(offset, bytes)=>{
                            void offset;
                            for (let at = 0; at < bytes.length; at += 32768)
                            {
                                const count = Math.min(32768, bytes.length - at);
                                if (bytes instanceof GuestSpan)
                                {
                                    guest.copy(buffer, bytes.address + at, count);
                                }
                                else
                                {
                                    guest.setBytes(buffer, bytes.subarray(at, at + count));
                                }
                                const wrote = (await host.call(context.write,
                                    [destination, buffer, count], thread)) >>> 0;
                                if (wrote !== count)
                                {
                                    throw new TargetError('the target would not take it');
                                }
                            }
                        };
                        return {
                            write,
                            writeGuest: write,
                            close: async()=>{
                                const answer = await tell(fdintCLOSE_FILE_INFO, text, at=>{
                                    guest.setIptr(at + N.hf, destination);
                                    guest.set16(at + N.date, entry.date);
                                    guest.set16(at + N.time, entry.time);
                                    guest.set16(at + N.attribs, entry.attributes & ~A_NAME_IS_UTF);
                                    guest.set16(at + N.iFolder, entry.folder);
                                });
                                if (answer === -1)
                                {
                                    aborted = true;
                                    failure = FDIERROR.USER_ABORT;
                                }
                            },
                        };
                    }, { cabinet });
                    if (failure !== FDIERROR.NONE)
                    {
                        return fail(context, failure);
                    }
                    return 1;
                }
                catch (e){
                    if (e instanceof TargetError)
                    {
                        return fail(context, FDIERROR.TARGET_FILE);
                    }
                    if (roomDenied(e))
                    {
                        return fail(context, FDIERROR.ALLOC_FAIL);
                    }
                    if (e instanceof CabinetError)
                    {
                        return fail(context, e.kind === 'format' ? FDIERROR.NOT_A_CABINET
                            : errorOf(e.kind));
                    }
                    throw e;
                }
                finally
                {
                    if (buffer)
                    {
                        host.free(buffer);
                    }
                    try
                    {
                        source?.release?.();
                    }
                    finally
                    {
                        if (file !== -1)
                        {
                            await host.call(context.close, [file], thread);
                        }
                    }
                }
            },
        },

        FDITruncateCabinet: {
            sig: 'BOOL FDITruncateCabinet(HFDI hfdi, char *pszCabinetName, USHORT iFolderToDelete)',
            convention: 'cdecl',
            handler: ()=>{
                host.divergence?.('FDITruncateCabinet', 'a cabinet is not rewritten');
                return 0;
            },
        },
    };
}

/** The numbers a notification callback is called with, for its tests. */
export const FDINT = Object.freeze({
    CABINET_INFO: fdintCABINET_INFO, PARTIAL_FILE: fdintPARTIAL_FILE, COPY_FILE: fdintCOPY_FILE,
    CLOSE_FILE_INFO: fdintCLOSE_FILE_INFO, NEXT_CABINET: fdintNEXT_CABINET,
    ENUMERATE: fdintENUMERATE,
});
export { FDIERROR };
