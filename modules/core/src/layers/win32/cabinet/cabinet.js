/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { GuestSpan, sourceFields } from '../../../system/byte-source.js';
import { createInflater, inflateMszipBlock } from '../../media/internal/inflate.js';
import { createLzxDecoder } from './lzx.js';
import { decodeAnsi } from '../kernel32/locale.js';

/**
 * The cabinet container, as the Cabinet SDK's "Microsoft Cabinet File
 * Format" lays it out: a CFHEADER, its CFFOLDERs and CFFILEs, and each
 * folder's CFDATA blocks, which decode to one stream the folder's files are
 * cut from by offset.
 *
 * What is read here is one cabinet on its own. A folder continued from or
 * into another cabinet of a set is reported as such and not decoded; so is
 * a compression type this build does not have (Quantum).
 */

/** @typedef {import('../../../system/byte-source.js').ByteSource} Bytes */
const EMPTY = new Uint8Array(0);
const SIGNATURE = 0x4643534d; // 'MSCF'
const HEADER_SIZE = 36;

const cfhdrPREV_CABINET = 0x0001;
const cfhdrNEXT_CABINET = 0x0002;
const cfhdrRESERVE_PRESENT = 0x0004;

const ifoldCONTINUED_FROM_PREV = 0xfffd;
/** CFFILE.iFolder of a file that begins in this cabinet's last folder and goes on in the next. */
export const ifoldCONTINUED_TO_NEXT = 0xfffe;

/** CFFOLDER.typeCompress: the method in the low nibble, LZX's window above. */
export const COMPRESSION = Object.freeze({ NONE: 0, MSZIP: 1, QUANTUM: 2, LZX: 3 });

/** Thrown for bytes that are not a cabinet, or one that cannot be read. */
export class CabinetError extends Error {
    /**
     * @param {string} message
     * @param {'format' | 'corrupt' | 'unsupported'} kind
     *        Not a cabinet at all; a cabinet whose data does not decode or
     *        whose checksums disagree; one using what this build lacks.
     */
    constructor(message, kind){
        super(message);
        this.kind = kind;
    }
}

/**
 * @typedef {Object} CabinetFile
 * @property {string} name
 * @property {number} size
 * @property {number} offset  Into its folder's uncompressed stream.
 * @property {number} folder  CFFILE.iFolder as stored, continuation values included.
 * @property {number} date @property {number} time  MS-DOS date and time.
 * @property {number} attributes
 *
 * @typedef {Object} CabinetFolder
 * @property {number} dataOffset  Where its first CFDATA is.
 * @property {number} blocks
 * @property {number} compression  The whole typeCompress word.
 *
 * @typedef {Object} Cabinet
 * @property {number} size         cbCabinet.
 * @property {number} setId
 * @property {number} index        iCabinet.
 * @property {number} flags
 * @property {Uint8Array} reserve  The per-cabinet reserved area.
 * @property {number} folderReserve @property {number} dataReserve
 * @property {string | null} previous @property {string | null} next
 *           The cabinets before and after this one in a set.
 * @property {string | null} nextDisk  The disk the next one is on.
 * @property {CabinetFolder[]} folders
 * @property {CabinetFile[]} files
 * @property {Uint8Array} bytes
 */

/**
 * The CFDATA checksum: the block's bytes XORed as little-endian ULONGs, a
 * short tail folded in as the SDK's own routine folds it.
 *
 * @param {Bytes} bytes @param {number} seed
 */
export function cabinetChecksum(bytes, seed){
    const whole = bytes.length - bytes.length % 4;
    if (bytes instanceof GuestSpan)
    {
        return bytes.guest.foldBytes(bytes.address, bytes.length,
            (sum, offset, chunk)=>checksumPart(sum, offset, chunk, whole, bytes.length), seed);
    }
    return checksumPart(seed, 0, bytes, whole, bytes.length);
}

/**
 * Word positions are relative to the block, not the physical page. Only
 * the final one to three bytes use the format's reversed byte order.
 * @param {number} sum @param {number} offset @param {Uint8Array} chunk
 * @param {number} whole @param {number} length
 */
function checksumPart(sum, offset, chunk, whole, length){
    let at = 0;
    for (; at < chunk.length && ((offset + at) & 3); at++)
    {
        const pos = offset + at;
        sum ^= chunk[at] << ((pos < whole ? pos & 3 : length - 1 - pos) * 8);
    }
    for (; at + 4 <= chunk.length; at += 4)
    {
        sum ^= chunk[at] | (chunk[at + 1] << 8) | (chunk[at + 2] << 16) | (chunk[at + 3] << 24);
    }
    for (; at < chunk.length; at++)
    {
        const pos = offset + at;
        sum ^= chunk[at] << ((pos < whole ? pos & 3 : length - 1 - pos) * 8);
    }
    return sum >>> 0;
}

/**
 * A name, in the ANSI page a cabinet keeps its names in, which is also the
 * page the names an INF and a program pass beside it are read in.
 *
 * @param {Bytes} bytes @param {import('../../../system/port.js').GuestFields} view
 * @param {number} at
 */
const cString = (bytes, view, at)=>{
    let end = at;
    while (end < bytes.length && view.getUint8(end) !== 0)
    {
        end++;
    }
    if (end >= bytes.length)
    {
        throw new CabinetError('a name runs off the end of the cabinet', 'format');
    }
    const text = bytes instanceof GuestSpan
        ? bytes.guest.foldBytes(bytes.address + at, end - at,
            (name, _, part)=>name + decodeAnsi(part), '')
        : decodeAnsi(bytes.subarray(at, end));
    return { text, next: end + 1 };
};

/**
 * Reads a cabinet's directory: header, folders, files.
 *
 * @param {Bytes} bytes
 * @param {boolean} [directoryOnly] Callback windows expire on the next read.
 * @returns {Cabinet}
 */
export function readCabinet(bytes, directoryOnly = bytes instanceof GuestSpan){
    if (bytes.length < HEADER_SIZE)
    {
        throw new CabinetError('too short for a cabinet header', 'format');
    }
    const view = sourceFields(bytes);
    if (view.getUint32(0, true) !== SIGNATURE)
    {
        throw new CabinetError('no MSCF signature', 'format');
    }
    const size = view.getUint32(8, true);
    const filesAt = view.getUint32(16, true);
    const versionMinor = view.getUint8(24);
    const versionMajor = view.getUint8(25);
    if (versionMajor !== 1 || versionMinor !== 3)
    {
        throw new CabinetError(`cabinet version ${versionMajor}.${versionMinor}`, 'unsupported');
    }
    const folderCount = view.getUint16(26, true);
    const fileCount = view.getUint16(28, true);
    const flags = view.getUint16(30, true);
    let at = HEADER_SIZE;
    const kept = directoryOnly || bytes instanceof GuestSpan ? EMPTY : bytes;
    let reserve = EMPTY;
    let folderReserve = 0;
    let dataReserve = 0;
    if (flags & cfhdrRESERVE_PRESENT)
    {
        if (at + 4 > bytes.length)
        {
            throw new CabinetError('a reserve header runs off the end', 'format');
        }
        const headerReserve = view.getUint16(at, true);
        folderReserve = view.getUint8(at + 2);
        dataReserve = view.getUint8(at + 3);
        at += 4;
        if (at + headerReserve > bytes.length)
        {
            throw new CabinetError('the header reserve runs off the end', 'format');
        }
        if (kept !== EMPTY)
        {
            reserve = kept.slice(at, at + headerReserve);
        }
        at += headerReserve;
    }
    /** @type {string | null} */
    let previous = null;
    /** @type {string | null} */
    let next = null;
    /** @type {string | null} */
    let nextDisk = null;
    if (flags & cfhdrPREV_CABINET)
    {
        const cabinet = cString(bytes, view, at);
        previous = cabinet.text;
        at = cString(bytes, view, cabinet.next).next;
    }
    if (flags & cfhdrNEXT_CABINET)
    {
        const cabinet = cString(bytes, view, at);
        next = cabinet.text;
        const disk = cString(bytes, view, cabinet.next);
        nextDisk = disk.text;
        at = disk.next;
    }
    /** @type {CabinetFolder[]} */
    const folders = [];
    for (let i = 0; i < folderCount; i++)
    {
        if (at + 8 > bytes.length)
        {
            throw new CabinetError('the folder table runs off the end', 'format');
        }
        folders.push({
            dataOffset: view.getUint32(at, true),
            blocks: view.getUint16(at + 4, true),
            compression: view.getUint16(at + 6, true),
        });
        at += 8 + folderReserve;
    }
    /** @type {CabinetFile[]} */
    const files = [];
    at = filesAt;
    for (let i = 0; i < fileCount; i++)
    {
        if (at + 16 > bytes.length)
        {
            throw new CabinetError('the file table runs off the end', 'format');
        }
        const name = cString(bytes, view, at + 16);
        files.push({
            size: view.getUint32(at, true),
            offset: view.getUint32(at + 4, true),
            folder: view.getUint16(at + 8, true),
            date: view.getUint16(at + 10, true),
            time: view.getUint16(at + 12, true),
            attributes: view.getUint16(at + 14, true),
            name: name.text,
        });
        at = name.next;
    }
    return {
        size, setId: view.getUint16(32, true), index: view.getUint16(34, true), flags,
        reserve, folderReserve, dataReserve, previous, next, nextDisk, folders, files, bytes: kept,
    };
}

/**
 * The folder a file's bytes come from, or null for one continued from or
 * into another cabinet, which a single cabinet cannot answer for.
 *
 * @param {Cabinet} cabinet @param {CabinetFile} file
 */
export const folderOf = (cabinet, file)=>(file.folder >= ifoldCONTINUED_FROM_PREV
    ? null : cabinet.folders[file.folder] ?? null);

/**
 * The decoder a folder's typeCompress names: each block in, its bytes out,
 * the history carried from block to block inside it. The bytes are good until
 * the next block.
 *
 * @param {number} compression
 * @param {(size: number) => Uint8Array} [place]  Memory for a decoder to work in.
 * @returns {(block: Uint8Array, size: number) => Uint8Array}
 */
export function createFolderDecoder(compression, place){
    const method = compression & 0x0f;
    if (method === COMPRESSION.NONE)
    {
        return (block, size)=>{
            checkStoredSize(block.length, size);
            return block;
        };
    }
    if (method === COMPRESSION.MSZIP)
    {
        const inflater = createInflater();
        return (block, size)=>inflateMszipBlock(inflater, block, size);
    }
    if (method === COMPRESSION.LZX)
    {
        const lzx = createLzxDecoder((compression >> 8) & 0x1f, place);
        return (block, size)=>lzx.decodeFrame(block, size);
    }
    throw new CabinetError(`compression type ${method}`, 'unsupported');
}

/** @param {number} packed @param {number} size */
function checkStoredSize(packed, size){
    if (packed !== size)
    {
        throw new CabinetError('a stored block whose sizes differ', 'corrupt');
    }
}

/**
 * CFDATA covers the payload first, then the header from cbData on.
 * @param {Bytes} header @param {Bytes} block @param {number} checksum
 * @param {number} size @param {number} index @param {boolean} [stored]
 */
export function checkBlock(header, block, checksum, size, index, stored = false){
    if (size === 0)
    {
        throw new CabinetError('a data block continued into the next cabinet', 'unsupported');
    }
    if (checksum !== 0 && cabinetChecksum(header, cabinetChecksum(block, 0)) !== checksum)
    {
        throw new CabinetError('data block ' + index + ' fails its checksum', 'corrupt');
    }
    if (stored)
    {
        checkStoredSize(block.length, size);
    }
}

/**
 * @param {(block: Uint8Array, size: number) => Uint8Array} decode
 * @param {Bytes} header  The header from cbData through its reserve.
 * @param {Uint8Array} block @param {number} checksum @param {number} size
 * @param {number} index  For the error.
 */
export function decodeBlock(decode, header, block, checksum, size, index){
    checkBlock(header, block, checksum, size, index);
    try
    {
        return decode(block, size);
    }
    catch (e){
        if (e instanceof CabinetError)
        {
            throw e;
        }
        throw new CabinetError(`data block ${index}: ${/** @type {Error} */ (e).message}`,
            'corrupt');
    }
}

/**
 * Decodes one folder's whole stream.
 *
 * @param {Cabinet} cabinet @param {number} index
 * @returns {Uint8Array}
 */
export function decodeFolder(cabinet, index){
    const folder = cabinet.folders[index];
    if (!folder)
    {
        throw new CabinetError(`no folder ${index}`, 'format');
    }
    const { bytes } = cabinet;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const decode = createFolderDecoder(folder.compression);

    let total = 0;
    for (let i = 0, at = folder.dataOffset; i < folder.blocks && at + 8 <= bytes.length; i++)
    {
        total += view.getUint16(at + 6, true);
        at += 8 + cabinet.dataReserve + view.getUint16(at + 4, true);
    }
    const stream = new Uint8Array(total);
    let offset = 0;
    let at = folder.dataOffset;
    for (let i = 0; i < folder.blocks; i++)
    {
        if (at + 8 + cabinet.dataReserve > bytes.length)
        {
            throw new CabinetError('a data block runs off the end', 'corrupt');
        }
        const checksum = view.getUint32(at, true);
        const packed = view.getUint16(at + 4, true);
        const size = view.getUint16(at + 6, true);
        const start = at + 8 + cabinet.dataReserve;
        if (start + packed > bytes.length)
        {
            throw new CabinetError('a data block runs off the end', 'corrupt');
        }
        const block = bytes.subarray(start, start + packed);
        const out = decodeBlock(decode, bytes.subarray(at + 4, at + 8 + cabinet.dataReserve),
            block, checksum, size, i);
        stream.set(out, offset);
        offset += out.length;
        at = start + packed;
    }
    return stream;
}
