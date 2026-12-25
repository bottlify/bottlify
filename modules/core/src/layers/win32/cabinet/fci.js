/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * cabinet.dll's File Compression Interface: how a program makes a cabinet.
 *
 * As with FDI the program supplies every service -- memory, files, a
 * temporary file's name -- as C callbacks, and the library knows only the
 * format. FCIAddFile reads a file through the program's open-info, read and
 * close callbacks into the folder being filled; a change of compression, or
 * FCIFlushFolder, closes the folder; FCIFlushCabinet writes the cabinet to
 * CCAB's szCabPath and szCab through the program's open, write and close,
 * telling its file-placed callback of each file and its status callback of
 * each file and the cabinet. The folders are kept here rather than in the
 * program's temporary files, which nothing but the library reads.
 *
 * A cabinet is written uncompressed or MSZIP: each block "CK" and a raw
 * DEFLATE stream of up to 32 KiB, compressed by the platform's deflate-raw
 * (CompressionStream), with a checksum. A set of cabinets -- a folder
 * spilling into the next as CCAB's cb asks -- is not made: one cabinet
 * holds everything, and a cabinet larger than cb is reported.
 */

import { ByteRange, roomDenied } from '../../../system/byte-range.js';
import { cabinetChecksum, COMPRESSION } from './cabinet.js';
import { encodeAnsi, encodeAnsiInto } from '../kernel32/locale.js';
import { CCAB_LAYOUT, ERF } from './structs.js';
import { readToEnd } from '../common/stream-read.js';

/** FCIERR values an ERF's erfOper carries. */
export const FCIERR = Object.freeze({
    NONE: 0, OPEN_SRC: 1, READ_SRC: 2, ALLOC_FAIL: 3, TEMP_FILE: 4, BAD_COMPR_TYPE: 5,
    CAB_FILE: 6, USER_ABORT: 7, MCI_FAIL: 8, CAB_FORMAT_LIMIT: 9,
});

/** The progress callback's kinds. */
const statusFile = 0;
const statusFolder = 1;
const statusCabinet = 2;

/** An uncompressed CFDATA block's largest size, MSZIP's too. */
const BLOCK = 32768;

/** CCAB's fields (fci.h, packed to four): sizes, reserves, numbers, then the names. */
/** CCAB: no pointers, one layout at either width. */
const CCAB = CCAB_LAYOUT.at(4);
/** CCAB's names, a char[256] each. */
const NAME = 256;

/** _A_EXEC: the file is to be run when extracted. */
const A_EXEC = 0x40;

/** How the program is asked to open the cabinet: _O_RDWR | _O_CREAT | _O_TRUNC | _O_BINARY. */
const O_CABINET = 0x0002 | 0x0100 | 0x0200 | 0x8000;
/** _S_IREAD | _S_IWRITE. */
const S_READ_WRITE = 0x0100 | 0x0080;

/** How much of a file is read from the program, or written to it, in one callback. */
const CHUNK = 64 * 1024;

/**
 * @typedef {Uint8Array | {length: number,
 *     readInto: (offset: number, into: Uint8Array) => void}} FileData
 *
 * @typedef {Object} CabinetFileSpec
 * @property {string} name @property {FileData} data
 * @property {number} date @property {number} time @property {number} attribs
 *
 * @typedef {Object} CabinetFolderSpec
 * @property {number} compression  COMPRESSION.NONE or MSZIP.
 * @property {CabinetFileSpec[]} files
 *
 * @typedef {Object} CabinetSpec
 * @property {number} setID @property {number} iCabinet
 * @property {{ header: number, folder: number, data: number }} [reserve]
 * @property {CabinetFolderSpec[]} folders
 */

/**
 * A folder is one stream, including when a block cuts across files.
 * @param {CabinetFolderSpec} folder
 */
function folderSource(folder){
    let file = 0;
    let offset = 0;
    /** @param {Uint8Array} into */
    return into=>{
        for (let at = 0; at < into.length;)
        {
            const { data } = folder.files[file];
            const count = Math.min(data.length - offset, into.length - at);
            if (data instanceof Uint8Array)
            {
                into.set(data.subarray(offset, offset + count), at);
            }
            else if (count)
            {
                data.readInto(offset, into.subarray(at, at + count));
            }
            at += count;
            offset += count;
            if (offset === data.length)
            {
                file++;
                offset = 0;
            }
        }
    };
}

/** @param {ByteRange} output @param {number} size */
function roomFor(output, size){
    if (output.bytes.length < size)
    {
        const wanted = Math.max(output.bytes.length * 2, size);
        try
        {
            output.reserve(wanted);
        }
        catch (e){
            if (!roomDenied(e) || wanted === size)
            {
                throw e;
            }
            output.reserve(size);
        }
    }
}

/**
 * Write into one growing destination. Stored blocks go directly to their final
 * offsets. MSZIP lends the browser one bounded, non-shared block at a time.
 * @param {CabinetSpec} spec @param {ByteRange} output
 */
export async function writeCabinet(spec, output){
    const reserve = spec.reserve ?? { header: 0, folder: 0, data: 0 };
    const reserved = reserve.header > 0 || reserve.folder > 0 || reserve.data > 0;
    const headerSize = 36 + (reserved ? 4 + reserve.header : 0);
    const folderSize = 8 + reserve.folder;
    const filesAt = headerSize + folderSize * spec.folders.length;
    const dataHeader = 8 + reserve.data;
    let files = 0;
    let dataAt = filesAt;
    let stored = 0;
    for (const folder of spec.folders)
    {
        let size = 0;
        for (const file of folder.files)
        {
            files++;
            size += file.data.length;
            dataAt += 17 + file.name.length;
        }
        if (folder.compression !== COMPRESSION.MSZIP)
        {
            stored += size + Math.ceil(size / BLOCK) * dataHeader;
        }
    }
    output.reserve(dataAt + stored);
    output.bytes.fill(0, 0, dataAt);
    output.used = dataAt;
    let view = new DataView(output.bytes.buffer, output.bytes.byteOffset, dataAt);
    view.setUint32(0, 0x4643534d, true);
    view.setUint32(16, filesAt, true);
    view.setUint16(24, 0x103, true);
    view.setUint16(26, spec.folders.length, true);
    view.setUint16(28, files, true);
    view.setUint16(30, reserved ? 4 : 0, true);
    view.setUint16(32, spec.setID, true);
    view.setUint16(34, spec.iCabinet, true);
    if (reserved)
    {
        view.setUint16(36, reserve.header, true);
        view.setUint8(38, reserve.folder);
        view.setUint8(39, reserve.data);
    }
    let entry = filesAt;
    let scratch;
    for (const [index, folder] of spec.folders.entries())
    {
        let size = 0;
        for (const file of folder.files)
        {
            view.setUint32(entry, file.data.length, true);
            view.setUint32(entry + 4, size, true);
            view.setUint16(entry + 8, index, true);
            view.setUint16(entry + 10, file.date, true);
            view.setUint16(entry + 12, file.time, true);
            view.setUint16(entry + 14, file.attribs, true);
            encodeAnsiInto(file.name, output.bytes, entry + 16);
            entry += 17 + file.name.length;
            size += file.data.length;
        }
        const at = headerSize + index * folderSize;
        view.setUint32(at, output.used, true);
        view.setUint16(at + 4, Math.ceil(size / BLOCK), true);
        view.setUint16(at + 6, folder.compression, true);
        const read = folderSource(folder);
        for (let start = 0; start < size; start += BLOCK)
        {
            const length = Math.min(BLOCK, size - start);
            const base = output.used;
            const body = base + dataHeader;
            let packed = length;
            if (folder.compression === COMPRESSION.MSZIP)
            {
                scratch ??= new Uint8Array(BLOCK);
                const plain = scratch.subarray(0, length);
                read(plain);
                const stream = new Blob([plain]).stream()
                    .pipeThrough(new CompressionStream('deflate-raw'));
                const data = new Uint8Array(await new Response(stream).arrayBuffer());
                packed = data.length + 2;
                roomFor(output, body + packed);
                output.bytes[body] = 0x43;
                output.bytes[body + 1] = 0x4b;
                output.bytes.set(data, body + 2);
            }
            else
            {
                roomFor(output, body + length);
                read(output.bytes.subarray(body, body + length));
            }
            const bytes = output.bytes;
            output.used = body + packed;
            view = new DataView(bytes.buffer, bytes.byteOffset, output.used);
            bytes.fill(0, base + 8, body);
            view.setUint16(base + 4, packed, true);
            view.setUint16(base + 6, length, true);
            const checksum = cabinetChecksum(bytes.subarray(body, output.used), 0);
            view.setUint32(base, cabinetChecksum(bytes.subarray(base + 4, body), checksum), true);
        }
    }
    view.setUint32(8, output.used, true);
    return output.result();
}

/**
 * @typedef {Object} FciHost
 * @property {import('../common/guest.js').Guest} guest  the process's memory, at its width
 * @property {(bytes: number) => number} allocate
 * @property {(address: number) => void} free
 * @property {(entry: number, args: number[], thread?: any) => number | Promise<number>} call
 * @property {() => any} callerThread
 * @property {(api: string, detail: string) => void} [divergence]
 */

/**
 * @typedef {Object} FciContext
 * @property {number} erf @property {number} placed @property {number} open
 * @property {number} read @property {number} write @property {number} close
 * @property {number} ccab  A copy of the program's CCAB, in guest memory.
 * @property {number} pv
 * @property {CabinetFolderSpec[]} folders  Closed folders.
 * @property {CabinetFolderSpec | null} folder  The one being filled.
 * @property {boolean} [flushing]  The folder inputs are borrowed across compression.
 * @property {number[]} blocks  The added files' bytes, in the process's heap until
 *     the cabinet is written or the context destroyed.
 */

/**
 * @param {FciHost} host
 */
export function createFciFunctions(host){
    /** @type {Map<number, FciContext>} */
    const contexts = new Map();
    let next = 0x0fc10001;

    const { guest } = host;

    /**
     * The ERF the program gave: what went wrong, and FALSE.
     *
     * @param {number} erf @param {number} code @param {number} [type]  The C runtime's errno.
     */
    const fail = (erf, code, type = 0)=>{
        if (erf)
        {
            guest.set32(erf + ERF.erfOper, code);
            guest.set32(erf + ERF.erfType, type);
            guest.set32(erf + ERF.fError, code === FCIERR.NONE ? 0 : 1);
        }
        return 0;
    };

    /**
     * Guest memory for a call's buffers and strings, given back after it.
     */
    const scratch = ()=>{
        /** @type {number[]} */
        const held = [];
        return {
            /** @param {number} size */
            block(size){
                const at = host.allocate(Math.max(size, 4));
                if (!at)
                {
                    throw new Error('the guest heap has no room for an FCI buffer');
                }
                held.push(at);
                return at;
            },
            /** @param {string} text */
            string(text){
                const bytes = encodeAnsi(`${text}\0`);
                const at = this.block(bytes.length);
                guest.setBytes(at, bytes);
                return at;
            },
            release(){
                held.splice(0).forEach(at=>host.free(at));
            },
        };
    };

    /** The added files' blocks given back: written, or never to be. @param {FciContext} context */
    const releaseFiles = context=>{
        context.blocks.splice(0).forEach(at=>host.free(at));
    };

    /** The folder being filled closed, if there is one. @param {FciContext} context */
    const closeFolder = context=>{
        if (context.folder && context.folder.files.length > 0)
        {
            context.folders.push(context.folder);
        }
        context.folder = null;
    };

    /**
     * The cabinet written through the program's callbacks; the error, 0 for none.
     *
     * @param {FciContext} context @param {number} progress @param {any} thread
     */
    const flush = async(context, progress, thread)=>{
        const output = new ByteRange(guest.run);
        context.flushing = true;
        try
        {
            return await writeFolders(context, progress, thread, output);
        }
        catch (e){
            if (roomDenied(e))
            {
                return FCIERR.ALLOC_FAIL;
            }
            throw e;
        }
        finally
        {
            context.flushing = false;
            output.dispose();
        }
    };

    /**
     * @param {FciContext} context @param {number} progress @param {any} thread
     * @param {ByteRange} output
     */
    const writeFolders = async(context, progress, thread, output)=>{
        closeFolder(context);
        const ccab = context.ccab;
        const cut = (/** @type {number} */ name)=>guest.cstr(ccab + name, NAME);
        const bytes = await writeCabinet({
            setID: guest.u16(ccab + CCAB.setID), iCabinet: guest.i32(ccab + CCAB.iCab),
            reserve: { header: guest.u32(ccab + CCAB.cbReserveCFHeader),
                folder: guest.u32(ccab + CCAB.cbReserveCFFolder),
                data: guest.u32(ccab + CCAB.cbReserveCFData) },
            folders: context.folders,
        }, output);
        if (bytes.length > guest.u32(ccab + CCAB.cb))
        {
            host.divergence?.('FCIFlushCabinet', 'the cabinet is larger than CCAB.cb asks, '
                + 'and a set of cabinets is not made');
        }
        if (progress
            && ((await host.call(progress, [statusCabinet, bytes.length, bytes.length,
                context.pv], thread)) | 0) === -1)
        {
            return FCIERR.USER_ABORT;
        }
        const memory = scratch();
        try
        {
            const err = memory.block(4);
            const file = (await host.call(context.open, [memory.string(cut(CCAB.szCabPath)
                + cut(CCAB.szCab)), O_CABINET, S_READ_WRITE, err, context.pv], thread)) | 0;
            if (file === -1)
            {
                return FCIERR.CAB_FILE;
            }
            const buffer = memory.block(CHUNK);
            for (let at = 0; at < bytes.length; at += CHUNK)
            {
                const part = bytes.subarray(at, at + CHUNK);
                guest.setBytes(buffer, part);
                const wrote = (await host.call(context.write, [file, buffer, part.length, err,
                    context.pv], thread)) | 0;
                if (wrote !== part.length)
                {
                    await host.call(context.close, [file, err, context.pv], thread);
                    return FCIERR.CAB_FILE;
                }
            }
            await host.call(context.close, [file, err, context.pv], thread);
            context.folders = [];
            releaseFiles(context);
            return FCIERR.NONE;
        }
        finally
        {
            memory.release();
        }
    };

    /** @param {Uint8Array} into @param {number} offset @param {Uint8Array} part */
    const copyPart = (into, offset, part)=>{
        into.set(part, offset);
        return into;
    };

    /** @param {number} handle */
    const contextOf = handle=>{
        const found = contexts.get(handle >>> 0);
        return found && !found.flushing ? found : null;
    };

    return {
        /**
         * NULL for a missing callback or CCAB, with FCIERR_NONE in the ERF
         * and nothing more, as Windows answers it.
         */
        FCICreate: {
            sig: 'HFCI FCICreate(PERF perf, PFNFCIFILEPLACED pfnfcifp, PFNFCIALLOC pfna, '
                + 'PFNFCIFREE pfnf, PFNFCIOPEN pfnopen, PFNFCIREAD pfnread, '
                + 'PFNFCIWRITE pfnwrite, PFNFCICLOSE pfnclose, PFNFCISEEK pfnseek, '
                + 'PFNFCIDELETE pfndelete, PFNFCIGETTEMPFILE pfnfcigtf, PCCAB pccab, void *pv)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([erf, placed, alloc, free, open, read, write, close, seek, remove,
                temp, ccab, pv])=>{
                if ([placed, alloc, free, open, read, write, close, seek, remove, temp, ccab]
                    .some(entry=>!entry) || !erf)
                {
                    return fail(erf, FCIERR.NONE);
                }
                const copy = host.allocate(CCAB.SIZE);
                if (!copy)
                {
                    return fail(erf, FCIERR.ALLOC_FAIL);
                }
                guest.copy(copy, ccab, CCAB.SIZE);
                const handle = next++;
                contexts.set(handle, { erf: erf, placed: placed,
                    open: open,
                    read: read, write: write,
                    close: close, ccab: copy,
                    pv: pv, folders: [], folder: null, blocks: [] });
                fail(erf, FCIERR.NONE);
                return handle;
            },
        },

        /**
         * The file read whole through the open-info, read and close
         * callbacks into the folder being filled -- a new one when the
         * compression differs -- and the file-placed callback told.
         */
        FCIAddFile: {
            sig: 'BOOL FCIAddFile(HFCI hfci, char *pszSourceFile, char *pszFileName, '
                + 'BOOL fExecute, PFNFCIGETNEXTCABINET pfnfcignc, PFNFCISTATUS pfnfcis, '
                + 'PFNFCIGETOPENINFO pfnfcigoi, TCOMP typeCompress)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([handle, sourcePointer, namePointer, execute, , progress, openInfo,
                compress])=>{
                const context = contextOf(handle);
                if (!context)
                {
                    return 0;
                }
                const compression = (compress >>> 0) & 0xf;
                if (compression !== COMPRESSION.NONE && compression !== COMPRESSION.MSZIP)
                {
                    host.divergence?.('FCIAddFile', 'only uncompressed and MSZIP folders are '
                        + 'made, not LZX or Quantum');
                    return fail(context.erf, FCIERR.BAD_COMPR_TYPE);
                }
                if (!sourcePointer || !namePointer
                    || !openInfo)
                {
                    return fail(context.erf, FCIERR.OPEN_SRC);
                }
                const name = guest.cstr(namePointer, 256);
                const thread = host.callerThread();
                return (async()=>{
                    const memory = scratch();
                    try
                    {
                        const date = memory.block(2);
                        const time = memory.block(2);
                        const attribs = memory.block(2);
                        const err = memory.block(4);
                        const file = (await host.call(openInfo,
                            [sourcePointer, date,
                                time, attribs, err, context.pv], thread)) | 0;
                        if (file === -1)
                        {
                            return fail(context.erf, FCIERR.OPEN_SRC, guest.u32(err));
                        }
                        const { allocate, free } = host;
                        const block = await readToEnd({ allocate, free, guest },
                            async(at, want)=>(await host.call(context.read,
                                [file, at, want, err, context.pv], thread)) | 0,
                            { chunk: CHUNK });
                        await host.call(context.close, [file, err, context.pv], thread);
                        if (!block)
                        {
                            return fail(context.erf, FCIERR.READ_SRC, guest.u32(err));
                        }
                        // The file stays in the block it was read into until the cabinet
                        // is written: its bytes are taken where they lie when it is.
                        context.blocks.push(block.at);
                        const { length } = block;
                        if (context.folder && context.folder.compression !== compression)
                        {
                            closeFolder(context);
                        }
                        context.folder ??= { compression, files: [] };
                        context.folder.files.push({ name,
                            data: {
                                length,
                                readInto: (offset, into)=>{
                                    guest.foldBytes(block.at + offset, into.length,
                                        copyPart, into);
                                },
                            },
                            date: guest.u16(date), time: guest.u16(time),
                            attribs: guest.u16(attribs) | ((execute >>> 0) !== 0 ? A_EXEC : 0) });
                        if (progress
                            && ((await host.call(progress,
                                [statusFile, length, length, context.pv], thread)) | 0) === -1)
                        {
                            return fail(context.erf, FCIERR.USER_ABORT);
                        }
                        await host.call(context.placed, [context.ccab, namePointer,
                            length, 0, context.pv], thread);
                        fail(context.erf, FCIERR.NONE);
                        return 1;
                    }
                    finally
                    {
                        memory.release();
                    }
                })();
            },
        },

        /**
         * The folder being filled closed; the next
         *     file starts another
         */
        FCIFlushFolder: {
            sig: 'BOOL FCIFlushFolder(HFCI hfci, PFNFCIGETNEXTCABINET pfnfcignc, '
                + 'PFNFCISTATUS pfnfcis)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([handle, , progress])=>{
                const context = contextOf(handle);
                if (!context)
                {
                    return 0;
                }
                closeFolder(context);
                if (!progress)
                {
                    return 1;
                }
                const thread = host.callerThread();
                return Promise.resolve(host.call(progress, [statusFolder, 0, 0,
                    context.pv], thread)).then(answer=>((answer | 0) === -1
                    ? fail(context.erf, FCIERR.USER_ABORT) : 1));
            },
        },

        /**
         * The cabinet written to CCAB's szCabPath and szCab through the
         * program's open, write and close.
         */
        FCIFlushCabinet: {
            sig: 'BOOL FCIFlushCabinet(HFCI hfci, BOOL fGetNextCab, '
                + 'PFNFCIGETNEXTCABINET pfnfcignc, PFNFCISTATUS pfnfcis)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([handle, , , progress])=>{
                const context = contextOf(handle);
                if (!context)
                {
                    return 0;
                }
                const thread = host.callerThread();
                return flush(context, progress,
                    thread).then(code=>(code === FCIERR.NONE
                    ? (fail(context.erf, FCIERR.NONE), 1) : fail(context.erf, code)));
            },
        },

        FCIDestroy: {
            sig: 'BOOL FCIDestroy(HFCI hfci)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([handle])=>{
                const context = contextOf(handle);
                if (!context)
                {
                    return 0;
                }
                host.free(context.ccab);
                releaseFiles(context);
                contexts.delete(handle >>> 0);
                return 1;
            },
        },
    };
}
