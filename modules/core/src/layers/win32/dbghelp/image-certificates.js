/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { ERROR_DISK_FULL, truncateTo, writeAt } from '../kernel32/vfs.js';
import { verifyGuestRange, writeRange } from '../../../system/port.js';
import { ByteRange, roomDenied } from '../../../system/byte-range.js';
import { afterWait } from '../after-wait.js';
/**
 * imagehlp's certificate calls: the WIN_CERTIFICATE entries of a PE file's
 * certificate table, which the security directory (data directory 4) locates
 * by file offset, not by RVA.
 *
 * The table is a run of entries, each its own dwLength long (the eight bytes
 * of header counted) and padded to eight bytes. Adding one appends it to the
 * table, which is kept at the end of the file, where the Authenticode format
 * puts it; removing one closes the gap and the file ends where the table now
 * does. The directory entry is rewritten each time; the header's checksum is
 * left as it was, as ImageAddCertificate leaves it.
 *
 * The file is read as imagehlp reads it: its headers, then the table's range
 * the security directory names, into guest memory - never the image whole.
 */

const ERROR_INVALID_HANDLE = 6;
const ERROR_NOT_ENOUGH_MEMORY = 8;
const ERROR_ACCESS_DENIED = 5;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_BAD_EXE_FORMAT = 193;
const ERROR_INSUFFICIENT_BUFFER = 122;

/** ImageEnumerateCertificates' filter that takes every type. */
const CERT_SECTION_TYPE_ANY = 0xff;
const WIN_CERTIFICATE_HEADER = 8;
const SECURITY_DIRECTORY = 4;

/**
 * @typedef {Object} ImageFile
 * @property {string} path
 * @property {any} node
 * @property {boolean} [write]
 */

/**
 * @typedef {Object} ImageCertificatesHost
 * @property {() => any} [callerThread]  With `answering`, the bridge's: `afterWait`'s.
 * @property {<T>(thread: any, work: () => T) => T} [answering]
 * @property {import('../common/guest.js').Guest} guest
 * @property {(code: number) => void} setLastError
 * @property {(handle: number) => ImageFile | null} fileOf  A kernel32 file handle's file.
 * @property {import('../kernel32/vfs.js').ReadsInto & import('../kernel32/vfs.js').Writer & {
 *     stat: (path: string) => { size: number } | null,
 *     read: (node: any, offset: number, length: number) => Uint8Array | Promise<Uint8Array>,
 *     truncate: (node: any, size: number) => void }} files
 */

/** The most of a file's start its headers are looked for in. */
const HEAD_BYTES = 64 * 1024;

/**
 * Where the security directory's entry is in a PE image, and the table it
 * names; null for a file that is not one.
 *
 * @param {Uint8Array} bytes  the file's start
 * @returns {{ entry: number, offset: number, size: number } | null}
 */
export function securityDirectory(bytes){
    if (bytes.length < 0x40 || bytes[0] !== 0x4d || bytes[1] !== 0x5a)
    {
        return null;
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const pe = view.getUint32(0x3c, true);
    if (pe + 24 > bytes.length || view.getUint32(pe, true) !== 0x00004550)
    {
        return null;
    }
    const optional = pe + 24;
    const magic = view.getUint16(optional, true);
    const count = magic === 0x10b ? optional + 92 : magic === 0x20b ? optional + 108 : -1;
    if (count < 0 || count + 4 > bytes.length || view.getUint32(count, true) <= SECURITY_DIRECTORY)
    {
        return null;
    }
    const entry = count + 4 + SECURITY_DIRECTORY * 8;
    if (entry + 8 > bytes.length)
    {
        return null;
    }
    return { entry, offset: view.getUint32(entry, true), size: view.getUint32(entry + 4, true) };
}

/**
 * The entries of a certificate table, read as the bytes of its range.
 *
 * @param {Uint8Array} table @param {number} offset  where the range starts in the file
 * @returns {{ at: number, bytes: Uint8Array, type: number }[]}
 */
function certificatesIn(table, offset){
    const view = new DataView(table.buffer, table.byteOffset, table.byteLength);
    const certificates = [];
    for (let at = 0; at + WIN_CERTIFICATE_HEADER <= table.length;)
    {
        const length = view.getUint32(at, true);
        if (length < WIN_CERTIFICATE_HEADER || at + length > table.length)
        {
            break;
        }
        certificates.push({ at: offset + at, bytes: table.subarray(at, at + length),
            type: view.getUint16(at + 6, true) });
        at += (length + 7) & ~7;
    }
    return certificates;
}

/**
 * A PE image's security directory and the certificates its table holds,
 * from the file's bytes; null for a file that is not one.
 *
 * @param {Uint8Array} bytes
 */
export function certificateTable(bytes){
    const directory = securityDirectory(bytes);
    if (!directory)
    {
        return null;
    }
    const { offset, size } = directory;
    return { ...directory, certificates: offset !== 0 && size !== 0 && offset + size
        <= bytes.length ? certificatesIn(bytes.subarray(offset, offset + size), offset) : [] };
}

/** @param {ImageCertificatesHost} host */
export function createImageCertificateFunctions(host){
    const andThen = afterWait(host);
    const { guest } = host;
    /** @param {number} code */
    const fail = code=>{
        host.setLastError(code);
        return 0;
    };

    /**
     * Runs `then` on the file's size and its table, read from its headers and
     * the range they name, the reads waited for when they have to be.
     *
     * @param {number} handle
     * @param {(file: ImageFile, size: number,
     *     table: NonNullable<ReturnType<typeof certificateTable>>) => number} then
     * @returns {number | Promise<number>}
     */
    const withImage = (handle, then)=>{
        const file = host.fileOf(handle);
        const stat = file ? host.files.stat(file.path) : null;
        if (!file || !stat)
        {
            return fail(ERROR_INVALID_HANDLE);
        }
        /**
         * @template T, U
         * @param {T | Promise<T>} value @param {(arrived: T) => U | Promise<U>} next
         * @returns {U | Promise<U>}
         */
        const after = andThen;
        return after(host.files.read(file.node, 0, Math.min(stat.size, HEAD_BYTES)), head=>{
            const directory = securityDirectory(head);
            if (!directory)
            {
                return fail(ERROR_BAD_EXE_FORMAT);
            }
            const { offset, size } = directory;
            if (offset === 0 || size === 0 || offset + size > stat.size)
            {
                return then(file, stat.size, { ...directory, certificates: [] });
            }
            const table = new ByteRange(guest.run);
            /** @param {number} read */
            const use = read=>then(file, stat.size, { ...directory,
                certificates: certificatesIn(table.bytes.subarray(0, read), offset) });
            let answer;
            try
            {
                table.reserve(size);
                answer = after(host.files.readInto(file.node, offset, size, (bytes, at)=>
                    writeRange(table.bytes, at, bytes)), use);
            }
            catch (e){
                if (!roomDenied(e))
                {
                    throw e;
                }
                answer = fail(ERROR_NOT_ENOUGH_MEMORY);
            }
            finally
            {
                if (!(answer instanceof Promise))
                {
                    table.dispose();
                }
            }
            return answer instanceof Promise ? answer.finally(()=>table.dispose()) : answer;
        });
    };

    /**
     * Writes `entries` as the file's table, at the end of the file (where it
     * already ends the file, in place), and the directory entry for it.
     *
     * @param {ImageFile} file @param {number} fileSize
     * @param {NonNullable<ReturnType<typeof certificateTable>>} table
     * @param {(Uint8Array | { address: number, length: number })[]} entries
     */
    const rewrite = (file, fileSize, table, entries)=>{
        const atEnd = table.offset !== 0 && table.offset + table.size >= fileSize;
        const start = atEnd ? table.offset : (fileSize + 7) & ~7;
        const size = entries.reduce((sum, one)=>sum + Math.ceil(one.length / 8) * 8, 0);
        let at = start;
        let fits = true;
        /** @param {Uint8Array} bytes */
        const put = bytes=>{
            fits &&= writeAt(host.files, file.node, at, bytes) === bytes.length;
            at += bytes.length;
        };
        // An entry kept is written where it was or nearer the start, from memory.
        for (const one of entries)
        {
            if (one instanceof Uint8Array)
            {
                put(one);
            }
            else
            {
                guest.foldBytes(one.address, one.length, (_done, _offset, part)=>put(part),
                    /** @type {void} */ (undefined));
            }
            put(new Uint8Array(-one.length & 7));
        }
        // A table there was no room for goes: the directory still names the old one.
        const end = fits && (size > 0 || atEnd) ? at : fileSize;
        if (!truncateTo(host.files, file.node, end) || !fits)
        {
            return fail(ERROR_DISK_FULL);
        }
        const directory = new Uint8Array(8);
        const view = new DataView(directory.buffer);
        view.setUint32(0, size === 0 ? 0 : start, true);
        view.setUint32(4, size, true);
        return writeAt(host.files, file.node, table.entry, directory) === directory.length
            ? 1 : fail(ERROR_DISK_FULL);
    };

    return {
        ImageEnumerateCertificates: {
            sig: 'BOOL ImageEnumerateCertificates(HANDLE FileHandle, WORD TypeFilter, '
                + 'PDWORD CertificateCount, PDWORD Indices, DWORD IndexCount)',
            handler: (/** @type {number[]} */ [handle, filter, countAt, indices, room])=>
                withImage(handle, (_file, _bytes, table)=>{
                    if (!countAt)
                    {
                        return fail(ERROR_INVALID_PARAMETER);
                    }
                    const wanted = filter & 0xffff;
                    const matching = table.certificates.flatMap((one, index)=>
                        (wanted === CERT_SECTION_TYPE_ANY || one.type === wanted ? [index] : []));
                    guest.set32(countAt, matching.length);
                    if (indices !== 0)
                    {
                        matching.slice(0, room >>> 0).forEach((index, at)=>
                            guest.set32(indices + at * 4, index));
                    }
                    return 1;
                }),
        },

        ImageGetCertificateData: {
            sig: 'BOOL ImageGetCertificateData(HANDLE FileHandle, DWORD CertificateIndex, '
                + 'LPWIN_CERTIFICATE Certificate, PDWORD RequiredLength)',
            handler: (/** @type {number[]} */ [handle, index, out, lengthAt])=>
                withImage(handle, (_file, _bytes, table)=>{
                    const certificate = table.certificates[index >>> 0];
                    if (!certificate || !lengthAt)
                    {
                        return fail(ERROR_INVALID_PARAMETER);
                    }
                    const room = guest.u32(lengthAt);
                    guest.set32(lengthAt, certificate.bytes.length);
                    if (!out || room < certificate.bytes.length)
                    {
                        return fail(ERROR_INSUFFICIENT_BUFFER);
                    }
                    guest.setBytes(out, certificate.bytes);
                    return 1;
                }),
        },

        ImageAddCertificate: {
            sig: 'BOOL ImageAddCertificate(HANDLE FileHandle, LPWIN_CERTIFICATE Certificate, '
                + 'PDWORD Index)',
            handler: (/** @type {number[]} */ [handle, certificate, indexAt])=>
                withImage(handle, (file, size, table)=>{
                    if (!file.write)
                    {
                        return fail(ERROR_ACCESS_DENIED);
                    }
                    const length = certificate ? guest.u32(certificate) : 0;
                    if (length < WIN_CERTIFICATE_HEADER)
                    {
                        return fail(ERROR_INVALID_PARAMETER);
                    }
                    // Laid into the rewritten file before the call returns.
                    verifyGuestRange(guest, certificate, length);
                    const added = { address: certificate, length };
                    if (!rewrite(file, size, table, [...table.certificates.map(one=>one.bytes),
                        added]))
                    {
                        return 0;
                    }
                    if (indexAt !== 0)
                    {
                        guest.set32(indexAt, table.certificates.length);
                    }
                    return 1;
                }),
        },

        ImageRemoveCertificate: {
            sig: 'BOOL ImageRemoveCertificate(HANDLE FileHandle, DWORD Index)',
            handler: (/** @type {number[]} */ [handle, index])=>
                withImage(handle, (file, size, table)=>{
                    if (!file.write)
                    {
                        return fail(ERROR_ACCESS_DENIED);
                    }
                    if ((index >>> 0) >= table.certificates.length)
                    {
                        return fail(ERROR_INVALID_PARAMETER);
                    }
                    return rewrite(file, size, table, table.certificates
                        .filter((_, at)=>at !== (index >>> 0)).map(one=>one.bytes));
                }),
        },
    };
}
