/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A cabinet extracted as it is read, for one too large to hold.
 *
 * An installer package carries its files as one cabinet, hundreds of
 * megabytes, often a single folder: decoding the folder whole would hold all
 * of it before the first file is written. So the directory is read from the
 * cabinet's head, and each folder is then walked a data block at a time, its
 * output cut into the files it holds as it arrives -- at most one block's
 * bytes and the reads in flight are held at once. The blocks are read in
 * batches, because a source answers a large read far sooner than many small
 * ones.
 */

import { ByteRange } from '../../../system/byte-range.js';
import { byteOf, sourceAt, sourceFields } from '../../../system/byte-source.js';
import { writeRange } from '../../../system/port.js';
import {
    CabinetError, COMPRESSION, checkBlock, createFolderDecoder, decodeBlock, folderOf,
    ifoldCONTINUED_TO_NEXT, readCabinet,
} from './cabinet.js';

/**
 * A subarray expires on the next guest call or subarray request. An
 * address in a callback window remains valid until the next source read.
 * @typedef {import('../../../system/byte-source.js').GuestSpan} GuestSpan
 * @typedef {{length: number, subarray(start: number, stop: number): Uint8Array,
 *     span?: (start: number, stop: number) => GuestSpan}} ReadWindow
 */

/**
 * @typedef {Object} ByteSource
 * @property {number} [batch]
 * @property {number} [head] Initial directory read.
 * @property {number} size
 * @property {(offset: number, length: number, minimum?: number) =>
 *     ReadWindow | Promise<ReadWindow>} read
 * @property {() => void} [release]  What the source holds, given back when done.
 */

/**
 * Where an extracted file's bytes go; null from `sink` skips the file.
 *
 * @typedef {Object} FileSink
 * @property {(offset: number, bytes: Uint8Array) => void | Promise<void>} write
 * @property {(offset: number, bytes: GuestSpan) => void | Promise<void>} [writeGuest]
 * @property {() => void | Promise<void>} close
 */

/** How much of a cabinet's head is read first for its directory, and the batch size after. */
const EMPTY = new Uint8Array(0);
const HEAD = 64 * 1024;
const BATCH = 1024 * 1024;

/**
 * A cabinet's file on the volume, read into one range of the process's memory: each
 * read lets go of the last, `release` of the range.
 *
 * @param {import('../kernel32/vfs.js').ReadsInto} files @param {any} node
 * @param {number} size @param {import('../../../system/byte-range.js').ByteRun} [run]
 * @returns {ByteSource & { release: () => void }}
 */
export function fileSource(files, node, size, run){
    const range = new ByteRange(run);
    return {
        size,
        async read(offset, length){
            range.reserveInRun(length);
            const count = await files.readInto(node, offset, length, (part, at)=>
                writeRange(range.bytes, at, part));
            return range.bytes.subarray(0, count);
        },
        release: ()=>range.dispose(),
    };
}

/** @param {ReadWindow} window @param {number} start @param {number} end */
function borrow(window, start, end){
    const span = window.span?.(start, end);
    return span ? sourceAt(span.guest, span.address, span.length) : window.subarray(start, end);
}

/**
 * Reads a cabinet's directory from the start of a source, reading more of
 * it until the file table fits.
 *
 * @param {ByteSource} source
 */
export async function readCabinetHead(source){
    let length = Math.min(source.size, source.head ?? HEAD);
    for (;;)
    {
        const window = await source.read(0, length);
        const head = borrow(window, 0, window.length);
        // Only a directory that does not fit in what was read asks for more;
        // bytes that are not a cabinet at all are refused on their first four.
        if (head.length >= 4 && (byteOf(head, 0) !== 0x4d || byteOf(head, 1) !== 0x53
            || byteOf(head, 2) !== 0x43 || byteOf(head, 3) !== 0x46))
        {
            throw new CabinetError('no MSCF signature', 'format');
        }
        try
        {
            // The directory alone: the bytes read are the source's until the next read.
            return readCabinet(head, true);
        }
        catch (e){
            if (!(e instanceof CabinetError) || e.kind !== 'format' || length >= source.size)
            {
                throw e;
            }
            length = Math.min(source.size, length * 4);
        }
    }
}

/**
 * Extracts every file a sink is given for, folder by folder.
 *
 * @param {ByteSource} source
 * @param {(file: import('./cabinet.js').CabinetFile)
 *     => FileSink | null | Promise<FileSink | null>} sink
 * @param {{ eager?: boolean, cabinet?: import('./cabinet.js').Cabinet,
 *     run?: import('../../../system/byte-range.js').ByteRun,
 *     nextCabinet?: (cabinet: import('./cabinet.js').Cabinet) => Promise<void> }} [options]
 *        `eager`: every file of a folder is asked for before the folder is
 *        read, so a folder none is wanted from is not read at all; otherwise
 *        each is asked for as the output reaches it, which is the order an
 *        extractor that is told of a file when it is about to be written
 *        expects. `nextCabinet`: the files that go on into the next cabinet
 *        are asked for too, as FDI tells of them, and the last folder's
 *        block that goes on there is told of by calling it, as FDI's
 *        fdintNEXT_CABINET; reading on in the next is not done here. `run`:
 *        the process's memory, which an LZX folder is decoded in.
 * @returns {Promise<void>}
 */
export async function extractCabinet(source, sink, options = {}){
    const memory = new ByteRange(options.run);
    try
    {
        await extractFolders(source, sink, options, memory);
    }
    finally
    {
        memory.dispose();
    }
}

/**
 * @param {ByteSource} source @param {Parameters<typeof extractCabinet>[1]} sink
 * @param {NonNullable<Parameters<typeof extractCabinet>[2]>} options
 * @param {ByteRange} memory  What one folder's decoder after another works in.
 */
async function extractFolders(source, sink, options, memory){
    const { eager = false, nextCabinet } = options;
    const cabinet = options.cabinet ?? await readCabinetHead(source);
    const last = cabinet.folders.at(-1);
    for (const folder of cabinet.folders)
    {
        const wanted = cabinet.files.filter(file=>folderOf(cabinet, file) === folder
            || (nextCabinet && folder === last && file.folder === ifoldCONTINUED_TO_NEXT))
            .sort((left, right)=>left.offset - right.offset);
        if (wanted.length === 0)
        {
            continue;
        }
        const decode = createFolderDecoder(folder.compression, size=>{
            memory.reserveInRun(size);
            return memory.bytes.subarray(0, size);
        });
        // The files are asked for as the folder's output reaches them, one
        // after another, as an extractor that opens a file when it is told of
        // it and closes it when it has all of it expects them to be.
        let next = 0;
        /** @type {{ file: import('./cabinet.js').CabinetFile, out: FileSink }[]} */
        const open = [];
        /** @param {number} produced */
        const reach = async produced=>{
            while (next < wanted.length && wanted[next].offset <= produced)
            {
                const file = wanted[next++];
                const out = await sink(file);
                if (out)
                {
                    open.push({ file, out });
                }
            }
        };
        /** @param {number} produced */
        const finish = async produced=>{
            for (let index = 0; index < open.length;)
            {
                const { file, out } = open[index];
                if (file.offset + file.size <= produced)
                {
                    open.splice(index, 1);
                    await out.close();
                }
                else
                {
                    index++;
                }
            }
        };
        await reach(eager ? Infinity : 0);
        if (eager && open.length === 0)
        {
            continue;
        }
        const end = eager ? Math.max(...open.map(({ file })=>file.offset + file.size))
            : Math.max(...wanted.map(file=>file.offset + file.size));
        await finish(0);

        /** @type {ReadWindow} */
        let buffer = EMPTY;
        let bufferAt = folder.dataOffset;
        const batch = source.batch ?? BATCH;
        let ahead = batch;
        /** @param {number} offset @param {number} length */
        const ensure = async(offset, length)=>{
            if (offset < bufferAt || offset + length > bufferAt + buffer.length)
            {
                bufferAt = offset;
                buffer = await source.read(offset, Math.max(length,
                    Math.min(ahead, source.size - offset)), length);
                if (buffer.length < length)
                {
                    throw new CabinetError('a data block runs off the end', 'corrupt');
                }
            }
        };

        let at = folder.dataOffset;
        let produced = 0;
        for (let block = 0; block < folder.blocks && produced < end; block++)
        {
            const prefix = 8 + cabinet.dataReserve;
            await ensure(at, prefix);
            const view = sourceFields(borrow(buffer, at - bufferAt, at - bufferAt + prefix));
            const checksum = view.getUint32(0, true);
            const packed = view.getUint16(4, true);
            const size = view.getUint16(6, true);
            if (size === 0 && nextCabinet)
            {
                await nextCabinet(cabinet);
                throw new CabinetError('a folder continued into the next cabinet is not read on'
                    + ' there', 'unsupported');
            }
            if (buffer.span && (folder.compression & 0x0f) === COMPRESSION.NONE)
            {
                // Stored blocks normally repeat the same width. A round
                // batch would end just short of another complete record.
                const width = prefix + packed;
                ahead = Math.max(1, Math.floor(batch / width)) * width;
            }
            // The read may move the window. Borrow the record only after
            // both header and payload are in it.
            await ensure(at, prefix + packed);
            const start = at - bufferAt;
            const data = start + prefix;
            /** @type {Uint8Array | null} */
            let out;
            if (buffer.span)
            {
                const header = borrow(buffer, start + 4, data);
                if ((folder.compression & 0x0f) === COMPRESSION.NONE)
                {
                    checkBlock(header, borrow(buffer, data, data + packed), checksum,
                        size, block, true);
                    out = null;
                }
                else
                {
                    // Only the codec needs a contiguous compressed payload.
                    out = decodeBlock(decode, header, buffer.subarray(data, data + packed),
                        checksum, size, block);
                }
            }
            else
            {
                const record = buffer.subarray(start, data + packed);
                out = decodeBlock(decode, record.subarray(4, prefix), record.subarray(prefix),
                    checksum, size, block);
            }
            // The block's bytes in pieces, cut where a file ends or the next
            // begins, so each file is opened, filled and closed before the one
            // after it is opened.
            const blockEnd = produced + (out?.length ?? size);
            let position = produced;
            await reach(position);
            while (position < blockEnd)
            {
                let boundary = blockEnd;
                for (const { file } of open)
                {
                    boundary = Math.min(boundary, file.offset + file.size);
                }
                if (next < wanted.length && wanted[next].offset > position)
                {
                    boundary = Math.min(boundary, wanted[next].offset);
                }
                for (const { file, out: target } of open)
                {
                    const from = Math.max(file.offset, position);
                    const to = Math.min(file.offset + file.size, boundary);
                    if (from < to)
                    {
                        if (out)
                        {
                            await target.write(from - file.offset,
                                out.subarray(from - produced, to - produced));
                        }
                        else if (target.writeGuest && buffer.span)
                        {
                            await target.writeGuest(from - file.offset,
                                buffer.span(data + from - produced, data + to - produced));
                        }
                        else
                        {
                            await target.write(from - file.offset,
                                buffer.subarray(data + from - produced, data + to - produced));
                        }
                    }
                }
                position = boundary;
                await finish(position);
                await reach(position);
                await finish(position);
            }
            produced = blockEnd;
            at += 8 + cabinet.dataReserve + packed;
        }
        if (produced < end)
        {
            throw new CabinetError('the folder ends before its files do', 'corrupt');
        }
    }
}
