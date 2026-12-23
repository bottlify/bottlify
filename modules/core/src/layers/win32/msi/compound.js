/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A compound file read where it lies, a sector at a time.
 *
 * An installer database is a compound file, and the one a game ships is
 * mostly the cabinet it carries as a stream: hundreds of megabytes, of which
 * a setup reads the tables first and the files one at a time, long after.
 * Reading it whole the way ole32's docfile parser does would hold all of it in
 * memory before the first table is looked at. So only the header, the FAT, the
 * directory and the mini stream's tables are read when the file is opened,
 * and a stream's bytes are read when they are asked for, the sector runs the
 * FAT names coalesced into as few reads as the file allows.
 *
 * The format is the one `../ole32/cfb.js` reads and writes; its tests build
 * files with that writer and read them back here.
 */

import { compareNames, nameKey } from '../ole32/cfb.js';
import { CFB_ENTRY, CFB_HEADER } from '../common/compound-writer.js';
import { GUID_SIZE, formatGuid } from '../../../system/guid.js';
import { fieldOf } from '../../../system/layout.js';
import { writeRange } from '../../../system/port.js';

const SIGNATURE = Object.freeze([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const HEADER_SIZE = CFB_HEADER.SIZE;
const DIRECTORY_ENTRY_SIZE = CFB_ENTRY.SIZE;
const MINI_SECTOR_SIZE = 64;
const HEADER_DIFAT_ENTRIES = /** @type {import('../../../system/layout.js').Field} */ (
    fieldOf(CFB_HEADER, 'difat')).count;

const MAXREGSECT = 0xfffffffa;
const ENDOFCHAIN = 0xfffffffe;
const NOSTREAM = 0xffffffff;

const TYPE_STORAGE = 1;
const TYPE_STREAM = 2;
const TYPE_ROOT = 5;

/**
 * Where the file's bytes come from: its size, and a read of any range of it,
 * answered at once or later.
 *
 * @typedef {Object} ByteSource
 * @property {number} size
 * @property {(offset: number, length: number) => Uint8Array | Promise<Uint8Array>} read
 * @property {(offset: number, length: number, put: (part: Uint8Array, at: number) => void)
 *     => number | Promise<number>} [readInto]  read, handed where the bytes lie.
 */

/**
 * One storage or stream, as the directory names it.
 *
 * @typedef {Object} CompoundNode
 * @property {string} name
 * @property {'storage' | 'stream'} kind
 * @property {number} size     A stream's length in bytes.
 * @property {number} start    Its first sector, or mini sector.
 * @property {Map<string, CompoundNode>} children  By `nameKey`; empty for a stream.
 * @property {string} [clsid]  A storage's class, as a GUID string: what says a
 *           storage is a transform rather than any other docfile.
 * @property {Uint8Array} [entry]  Its directory entry as the file holds it: the
 *           128 bytes a signature's metadata digest reads (`\x05MsiDigitalSignatureEx`).
 */

/**
 * @typedef {Object} CompoundFile
 * @property {CompoundNode} root
 * @property {(node: CompoundNode, offset: number, length: number) => Promise<Uint8Array>} read
 *           Bytes of a stream; a range past its end is cut short.
 * @property {(node: CompoundNode) => Promise<Uint8Array>} readAll
 */

/** Thrown for bytes that are not a compound file this reader can trust. */
export class CompoundError extends Error {}

/**
 * Runs of consecutive sectors in a chain, as [first, count]: what turns a
 * stream of a hundred thousand sectors into a handful of reads.
 *
 * @param {number[]} chain @returns {[number, number][]}
 */
const runsOf = chain=>{
    /** @type {[number, number][]} */
    const runs = [];
    for (const sector of chain)
    {
        const last = runs[runs.length - 1];
        if (last && last[0] + last[1] === sector)
        {
            last[1]++;
        }
        else
        {
            runs.push([sector, 1]);
        }
    }
    return runs;
};

/** @param {Uint8Array} bytes @param {number} at */
const field32 = (bytes, at)=>(bytes[at] | bytes[at + 1] << 8 | bytes[at + 2] << 16
    | bytes[at + 3] << 24) >>> 0;
/** @param {Uint8Array} bytes @param {number} at */
const field16 = (bytes, at)=>bytes[at] | bytes[at + 1] << 8;

/**
 * Opens a compound file over a byte source.
 *
 * @param {ByteSource} source
 * @returns {Promise<CompoundFile>}
 * @throws {CompoundError} when the bytes are not one, or are damaged
 */
export async function openCompound(source){
    if (source.size < HEADER_SIZE)
    {
        throw new CompoundError('shorter than a header');
    }
    const header = await source.read(0, HEADER_SIZE);
    if (!SIGNATURE.every((byte, index)=>header[index] === byte))
    {
        throw new CompoundError('not a compound file');
    }
    const sectorShift = field16(header, CFB_HEADER.sectorShift);
    if ((sectorShift !== 9 && sectorShift !== 12)
        || field16(header, CFB_HEADER.miniSectorShift) !== 6)
    {
        throw new CompoundError('unknown sector sizes');
    }
    const sectorSize = 1 << sectorShift;
    // A version 4 file pads its header to a whole sector; sector 0 follows.
    const sectorBase = sectorSize;
    // A file may end partway into its last sector, where the stream in it
    // ends: Windows opens such a package, and what is missing reads as zeros.
    const sectorCount = Math.ceil((source.size - sectorBase) / sectorSize);
    const wordsPerSector = sectorSize / 4;

    /**
     * The bytes of a chain's runs, concatenated, up to `size`.
     *
     * @param {[number, number][]} runs @param {number} size
     */
    const readRuns = async(runs, size)=>{
        const out = new Uint8Array(size);
        let at = 0;
        for (const [first, count] of runs)
        {
            if (at >= size)
            {
                break;
            }
            const take = Math.min(count * sectorSize, size - at);
            const offset = sectorBase + first * sectorSize;
            const length = Math.max(0, Math.min(take, source.size - offset));
            const into = at;
            /** @param {Uint8Array} part @param {number} within */
            const put = (part, within)=>writeRange(out, into + within, part);
            if (source.readInto)
            {
                await source.readInto(offset, length, put);
            }
            else
            {
                put(await source.read(offset, length), 0);
            }
            at += take;
        }
        return out;
    };

    /** @param {number[]} sectors @returns {Promise<Uint32Array>} */
    const wordsOf = async sectors=>{
        const bytes = await readRuns(runsOf(sectors), sectors.length * sectorSize);
        const words = new Uint32Array(sectors.length * wordsPerSector);
        for (let index = 0; index < words.length; index++)
        {
            words[index] = field32(bytes, index * 4);
        }
        return words;
    };

    /** @param {number} sector */
    const valid = sector=>sector <= MAXREGSECT && sector < sectorCount;

    // The DIFAT: the header's 109 FAT sector numbers, then a chain of
    // sectors whose last word names the next.
    const fatSectorCount = field32(header, CFB_HEADER.fatSectors);
    /** @type {number[]} */
    const fatSectors = [];
    for (let index = 0; index < HEADER_DIFAT_ENTRIES && fatSectors.length < fatSectorCount;
        index++)
    {
        fatSectors.push(field32(header, CFB_HEADER.difat + index * 4));
    }
    let difat = field32(header, CFB_HEADER.difatStart);
    const difatCount = field32(header, CFB_HEADER.difatSectors);
    for (let seen = 0; seen < difatCount && fatSectors.length < fatSectorCount; seen++)
    {
        if (!valid(difat))
        {
            throw new CompoundError('a DIFAT sector past the end');
        }
        const words = await wordsOf([difat]);
        for (let index = 0; index < wordsPerSector - 1 && fatSectors.length < fatSectorCount;
            index++)
        {
            fatSectors.push(words[index]);
        }
        difat = words[wordsPerSector - 1];
    }
    if (fatSectors.length !== fatSectorCount || !fatSectors.every(valid))
    {
        throw new CompoundError('the FAT is not where the header says');
    }
    const fat = await wordsOf(fatSectors);

    /**
     * Every sector of a chain, in order.
     *
     * @param {Uint32Array} table @param {number} first @param {number} limit
     */
    const chainOf = (table, first, limit)=>{
        /** @type {number[]} */
        const chain = [];
        let sector = first;
        while (sector !== ENDOFCHAIN)
        {
            // A chain cannot be longer than the table: one that is has looped.
            if (sector > MAXREGSECT || sector >= limit || sector >= table.length
                || chain.length >= table.length)
            {
                throw new CompoundError('a broken sector chain');
            }
            chain.push(sector);
            sector = table[sector];
        }
        return chain;
    };

    const directoryChain = chainOf(fat, field32(header, CFB_HEADER.directoryStart), sectorCount);
    const directory = await readRuns(runsOf(directoryChain), directoryChain.length * sectorSize);
    const entryCount = directory.length / DIRECTORY_ENTRY_SIZE;

    /** @param {number} index */
    const entryAt = index=>{
        const at = index * DIRECTORY_ENTRY_SIZE;
        const nameBytes = field16(directory, at + CFB_ENTRY.nameLength);
        const units = nameBytes >= 2 && nameBytes <= 64 && nameBytes % 2 === 0
            ? nameBytes / 2 - 1 : 0;
        let name = '';
        for (let unit = 0; unit < units; unit++)
        {
            const code = field16(directory, at + CFB_ENTRY.name + unit * 2);
            if (code === 0)
            {
                break;
            }
            name += String.fromCharCode(code);
        }
        const high = sectorShift === 9 ? 0 : field32(directory, at + CFB_ENTRY.sizeHigh);
        return {
            name,
            type: directory[at + CFB_ENTRY.type],
            left: field32(directory, at + CFB_ENTRY.left),
            right: field32(directory, at + CFB_ENTRY.right),
            child: field32(directory, at + CFB_ENTRY.child),
            start: field32(directory, at + CFB_ENTRY.start),
            size: field32(directory, at + CFB_ENTRY.size) + high * 0x1_0000_0000,
            clsid: formatGuid(directory.subarray(at + CFB_ENTRY.clsid,
                at + CFB_ENTRY.clsid + GUID_SIZE)),
            entry: directory.slice(at, at + DIRECTORY_ENTRY_SIZE),
        };
    };

    const rootEntry = entryAt(0);
    if (entryCount === 0 || rootEntry.type !== TYPE_ROOT)
    {
        throw new CompoundError('no root entry');
    }

    /**
     * A storage's children: its red-black tree walked from the child it names,
     * each entry visited once however the links are drawn.
     *
     * @param {number} first @param {Set<number>} visited
     * @returns {Map<string, CompoundNode>}
     */
    const childrenOf = (first, visited)=>{
        /** @type {Map<string, CompoundNode>} */
        const children = new Map();
        const pending = [first];
        while (pending.length > 0)
        {
            const index = /** @type {number} */ (pending.pop());
            if (index === NOSTREAM)
            {
                continue;
            }
            if (index >= entryCount || visited.has(index))
            {
                throw new CompoundError('a directory link out of place');
            }
            visited.add(index);
            const entry = entryAt(index);
            pending.push(entry.left, entry.right);
            if (entry.type !== TYPE_STORAGE && entry.type !== TYPE_STREAM)
            {
                continue;
            }
            children.set(nameKey(entry.name), {
                name: entry.name,
                kind: entry.type === TYPE_STORAGE ? 'storage' : 'stream',
                size: entry.size,
                start: entry.start,
                clsid: entry.clsid,
                entry: entry.entry,
                children: entry.type === TYPE_STORAGE
                    ? childrenOf(entry.child, visited) : new Map(),
            });
        }
        // In the order the directory compares names, which is the order an
        // enumeration on Windows hands them out.
        return new Map([...children.entries()]
            .sort(([, left], [, right])=>compareNames(left.name, right.name)));
    };

    /** @type {CompoundNode} */
    const root = {
        name: rootEntry.name, kind: 'storage', size: rootEntry.size, start: rootEntry.start,
        clsid: rootEntry.clsid, entry: rootEntry.entry,
        children: childrenOf(rootEntry.child, new Set([0])),
    };

    // The mini stream: the root's own chain, cut into 64-byte sectors that a
    // mini FAT chains. Small, so read once, and only if anything lives there.
    const cutoff = field32(header, CFB_HEADER.miniStreamCutoff);
    const miniFatChain = field32(header, CFB_HEADER.miniFatStart) <= MAXREGSECT
        ? chainOf(fat, field32(header, CFB_HEADER.miniFatStart), sectorCount) : [];
    const miniFat = miniFatChain.length > 0 ? await wordsOf(miniFatChain) : new Uint32Array(0);
    /** @type {Promise<Uint8Array> | null} */
    let miniStream = null;
    const miniStreamBytes = ()=>{
        miniStream ??= (async()=>{
            const chain = chainOf(fat, rootEntry.start, sectorCount);
            return readRuns(runsOf(chain), Math.min(rootEntry.size, chain.length * sectorSize));
        })();
        return miniStream;
    };

    /** @type {Map<CompoundNode, number[]>} */
    const chains = new Map();

    /** @type {CompoundFile['read']} */
    const read = async(node, offset, length)=>{
        const end = Math.min(node.size, offset + length);
        if (node.kind !== 'stream' || offset >= end)
        {
            return new Uint8Array(0);
        }
        if (node.size < cutoff)
        {
            let chain = chains.get(node);
            if (!chain)
            {
                chain = chainOf(miniFat, node.start, miniFat.length);
                chains.set(node, chain);
            }
            const mini = await miniStreamBytes();
            const out = new Uint8Array(end - offset);
            for (let at = offset; at < end;)
            {
                const sector = chain[Math.floor(at / MINI_SECTOR_SIZE)];
                const within = at % MINI_SECTOR_SIZE;
                const take = Math.min(MINI_SECTOR_SIZE - within, end - at);
                const from = sector * MINI_SECTOR_SIZE + within;
                if (sector === undefined || from + take > mini.length)
                {
                    throw new CompoundError('a mini stream chain past its end');
                }
                out.set(mini.subarray(from, from + take), at - offset);
                at += take;
            }
            return out;
        }
        let chain = chains.get(node);
        if (!chain)
        {
            chain = chainOf(fat, node.start, sectorCount);
            chains.set(node, chain);
        }
        if (chain.length * sectorSize < node.size)
        {
            throw new CompoundError('a stream shorter than its size');
        }
        const first = Math.floor(offset / sectorSize);
        const last = Math.floor((end - 1) / sectorSize);
        const bytes = await readRuns(runsOf(chain.slice(first, last + 1)),
            (last - first + 1) * sectorSize);
        const skip = offset - first * sectorSize;
        return bytes.subarray(skip, skip + end - offset);
    };

    return { root, read, readAll: node=>read(node, 0, node.size) };
}

/**
 * A byte source over bytes already in memory.
 *
 * @param {Uint8Array} bytes @returns {ByteSource}
 */
export const bytesSource = bytes=>({
    size: bytes.length,
    read: (offset, length)=>bytes.subarray(offset, offset + length),
});
