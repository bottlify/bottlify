/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The compound file binary format: what a docfile is on disk.
 *
 * A compound file is a small filesystem in one file. The file is cut into
 * sectors, a FAT says which sector follows which, and a directory of 128-byte
 * entries names storages and streams as a red-black tree per storage. Streams
 * under a cutoff live in one more level of the same scheme -- the mini stream,
 * itself an ordinary stream, cut into 64-byte mini sectors with a mini FAT of
 * their own -- so that a file of a hundred tiny streams is not a hundred
 * half-empty sectors.
 *
 * This file reads one into a tree of entries and writes such a tree back out
 * with the writer in ../common/compound-writer.js, the one every compound file
 * here is written with. Storage objects in storage.js own their resulting
 * streams. The file they came from can be a guest range, borrowed only
 * during the synchronous parse.
 *
 * Only version 3 (512-byte sectors) is written. Version 4 (4096-byte sectors)
 * is read, since the header names the sector size and nothing else differs.
 */

import {
    CFB_ENTRY, CFB_HEADER, MAX_NAME_LENGTH, compareNames, memorySource, nameKey, planCompound,
} from '../common/compound-writer.js';
import { GUID_NULL, GUID_SIZE, formatGuid } from '../../../system/guid.js';
import { guestFields, paddedUnsigned, paddedBigUnsigned } from '../../../system/port.js';
import { fieldOf } from '../../../system/layout.js';

export { MAX_NAME_LENGTH, compareNames, nameKey };

/** The eight bytes every compound file begins with. */
const SIGNATURE = Object.freeze([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

export const HEADER_SIZE = CFB_HEADER.SIZE;
const DIRECTORY_ENTRY_SIZE = CFB_ENTRY.SIZE;
const MINI_SECTOR_SIZE = 64;
/** A stream shorter than this lives in the mini stream. */
const MINI_STREAM_CUTOFF = 4096;
/** How many FAT sector numbers the header itself holds before DIFAT sectors are needed. */
const HEADER_DIFAT_ENTRIES = /** @type {import('../../../system/layout.js').Field} */ (
    fieldOf(CFB_HEADER, 'difat')).count;

/** Sector numbers with a meaning of their own. */
const MAXREGSECT = 0xfffffffa;
const ENDOFCHAIN = 0xfffffffe;
/** The directory's "no such entry". */
const NOSTREAM = 0xffffffff;

/** Directory entry object types. */
const TYPE_UNALLOCATED = 0;
const TYPE_STREAM = 2;
const TYPE_ROOT = 5;

/** The root entry's name, which is fixed by the format. */
const ROOT_NAME = 'Root Entry';

/**
 * One storage or stream. A storage's `children` is keyed by the name in the
 * form names are compared under -- upper case -- because that is how a
 * lookup by name works in the format itself.
 *
 * @typedef {import('../common/compound-writer.js').WriteStorage} WriteStorage
 *
 * @typedef {Object} CfbEntry
 * @property {string} name
 * @property {'storage' | 'stream'} kind
 * @property {string} clsid        Canonical GUID string; GUID_NULL for none.
 * @property {number} stateBits
 * @property {bigint} created      FILETIME; 0n when unset.
 * @property {bigint} modified
 * @property {Map<string, CfbEntry>} children  Empty for a stream.
 * @property {Uint8Array} data     Empty for a storage.
 */

/**
 * @param {string} name
 * @param {'storage' | 'stream'} kind
 * @returns {CfbEntry}
 */
export function createEntry(name, kind){
    return {
        name, kind, clsid: GUID_NULL, stateBits: 0, created: 0n, modified: 0n,
        children: new Map(), data: new Uint8Array(0),
    };
}

/** @returns {CfbEntry} an empty root */
export function createRoot(){
    return createEntry(ROOT_NAME, 'storage');
}

/**
 * @typedef {Uint8Array | { guest: import('../common/guest.js').Guest, address: number,
 *     length: number }} CompoundSource
 */

/** @param {CompoundSource} bytes */
export function isCompoundFile(bytes){
    return bytes.length >= HEADER_SIZE && hasCompoundSignature(bytes);
}

/** A commit checks only the signature of a file already opened.
 * @param {CompoundSource} bytes
 */
export function hasCompoundSignature(bytes){
    return bytes.length >= SIGNATURE.length && SIGNATURE.every((byte, index)=>
        (bytes instanceof Uint8Array ? bytes[index] : bytes.guest.u8(bytes.address + index))
            === byte);
}

/** @param {Uint8Array} into @param {number} offset @param {Uint8Array} piece */
function copyPiece(into, offset, piece){
    into.set(piece, offset);
    return into;
}

/**
 * Reads a compound file into its tree of entries.
 *
 * Damage is answered with null rather than a partial tree: a chain that
 * loops, a sector past the end or a directory entry pointing outside the
 * directory are all the same "this is not a docfile we can trust", and a
 * program is better told so than handed half of its data.
 *
 * @param {CompoundSource} given
 * @returns {CfbEntry | null} the root, or null if the bytes are not a compound file
 */
export function parseCompoundFile(given){
    if (!isCompoundFile(given))
    {
        return null;
    }
    const base = given instanceof Uint8Array ? 0 : given.address;
    const fields = given instanceof Uint8Array
        ? new DataView(given.buffer, given.byteOffset, given.length)
        : guestFields(given.guest, base, given.length);
    // The final sector may end within a field. Its missing bytes are zero.
    /** @param {number} at @param {number} length @param {Uint8Array} into @param {number} done */
    const copy = (at, length, into, done)=>{
        const count = Math.min(length, given.length - at);
        if (count > 0)
        {
            if (given instanceof Uint8Array)
            {
                into.set(given.subarray(at, at + count), done);
            }
            else
            {
                given.guest.foldBytes(base + at, count, copyPiece,
                    into.subarray(done, done + count));
            }
        }
    };
    /** @param {number} at */
    const guidAt = at=>{
        if (at + GUID_SIZE <= given.length)
        {
            return given instanceof Uint8Array ? formatGuid(given.subarray(at, at + GUID_SIZE))
                : given.guest.guid(base + at);
        }
        const partial = new Uint8Array(GUID_SIZE);
        copy(at, GUID_SIZE, partial, 0);
        return formatGuid(partial);
    };
    const sectorShift = paddedUnsigned(fields, CFB_HEADER.sectorShift, 2);
    const miniShift = paddedUnsigned(fields, CFB_HEADER.miniSectorShift, 2);
    if ((sectorShift !== 9 && sectorShift !== 12) || miniShift !== 6)
    {
        return null;
    }
    const sectorSize = 1 << sectorShift;
    // The header takes a whole sector -- a version 4 file pads it to 4096 --
    // and a file may end partway into its last one, where the stream in it
    // ends: Windows opens it, and what is missing reads as zeros.
    const sectorCount = Math.max(0, Math.ceil((given.length - sectorSize) / sectorSize));
    const entriesPerFatSector = sectorSize / 4;

    /** @param {number} sector */
    const sectorOffset = sector=>sectorSize + sector * sectorSize;
    // The DIFAT: which sectors hold the FAT. The header's own 109 entries
    // come first, then a chain of DIFAT sectors whose last word is the next.
    const fatSectorCount = paddedUnsigned(fields, CFB_HEADER.fatSectors, 4);
    /** @type {number[]} */
    const fatSectors = [];
    for (let index = 0; index < HEADER_DIFAT_ENTRIES && fatSectors.length < fatSectorCount; index++)
    {
        fatSectors.push(paddedUnsigned(fields, CFB_HEADER.difat + index * 4, 4));
    }
    let difatSector = paddedUnsigned(fields, CFB_HEADER.difatStart, 4);
    const difatCount = paddedUnsigned(fields, CFB_HEADER.difatSectors, 4);
    for (let seen = 0; seen < difatCount && difatSector <= MAXREGSECT; seen++)
    {
        if (difatSector >= sectorCount)
        {
            return null;
        }
        const at = sectorOffset(difatSector);
        for (let i = 0; i < entriesPerFatSector - 1 && fatSectors.length < fatSectorCount; i++)
        {
            fatSectors.push(paddedUnsigned(fields, at + i * 4, 4));
        }
        difatSector = paddedUnsigned(fields, at + sectorSize - 4, 4);
    }
    if (fatSectors.length !== fatSectorCount)
    {
        return null;
    }

    const fat = new Uint32Array(fatSectorCount * entriesPerFatSector);
    const fatBytes = new Uint8Array(fat.buffer);
    for (let index = 0; index < fatSectors.length; index++)
    {
        const sector = fatSectors[index];
        if (sector > MAXREGSECT || sector >= sectorCount)
        {
            return null;
        }
        copy(sectorOffset(sector), sectorSize, fatBytes, index * sectorSize);
    }

    /**
     * Validate the whole chain before allocating its output. The slow cursor
     * advances every other step, so cycles need no per-stream set.
     * @param {Uint32Array} table @param {number} first @param {number} limit
     */
    const chainLength = (table, first, limit)=>{
        let length = 0;
        let slow = first;
        for (let sector = first; sector !== ENDOFCHAIN;)
        {
            if (sector > MAXREGSECT || sector >= limit || sector >= table.length)
            {
                return -1;
            }
            sector = table[sector];
            if (++length % 2 === 0)
            {
                slow = table[slow];
            }
            if (sector === slow)
            {
                return -1;
            }
        }
        return length;
    };

    /** Only metadata needs a sector index. @param {number} first */
    const sectorIndex = first=>{
        const length = chainLength(fat, first, sectorCount);
        if (length < 0)
        {
            return null;
        }
        const sectors = new Uint32Array(length);
        let sector = first;
        for (let i = 0; i < length; i++)
        {
            sectors[i] = sector;
            sector = fat[sector];
        }
        return sectors;
    };

    /** @param {number} first @param {number} size @returns {Uint8Array | null} */
    const readChain = (first, size)=>{
        if (size === 0)
        {
            return new Uint8Array(0);
        }
        if (chainLength(fat, first, sectorCount) * sectorSize < size)
        {
            return null;
        }
        const out = new Uint8Array(size);
        let sector = first;
        for (let done = 0; done < size;)
        {
            const at = sectorOffset(sector);
            let take = sectorSize;
            while (done + take < size && fat[sector] === sector + 1)
            {
                take += sectorSize;
                sector++;
            }
            take = Math.min(take, size - done);
            copy(at, take, out, done);
            sector = fat[sector];
            done += take;
        }
        return out;
    };

    // The directory, as a flat list of entries; the tree is walked afterwards.
    const directoryChain = sectorIndex(paddedUnsigned(fields, CFB_HEADER.directoryStart, 4));
    if (!directoryChain)
    {
        return null;
    }
    const entriesPerDirectorySector = sectorSize / DIRECTORY_ENTRY_SIZE;
    /**
     * @type {{ name: string, type: number, left: number, right: number, child: number,
     *          clsid: string, stateBits: number, created: bigint, modified: bigint,
     *          start: number, size: number }[]}
     */
    const raw = [];
    for (const sector of directoryChain)
    {
        const start = sectorOffset(sector);
        for (let slot = 0; slot < entriesPerDirectorySector; slot++)
        {
            const at = start + slot * DIRECTORY_ENTRY_SIZE;
            const nameBytes = paddedUnsigned(fields, at + CFB_ENTRY.nameLength, 2);
            let name = '';
            // The length counts the terminator; a length of zero is an
            // unallocated entry and an odd one is damage, both read as empty.
            const units = nameBytes >= 2 && nameBytes <= 64 && nameBytes % 2 === 0
                ? nameBytes / 2 - 1
                : 0;
            for (let index = 0; index < units; index++)
            {
                const unit = paddedUnsigned(fields, at + CFB_ENTRY.name + index * 2, 2);
                if (unit === 0)
                {
                    break;
                }
                name += String.fromCharCode(unit);
            }
            // Version 3 files carry a 32-bit size and leave the high word to
            // chance, so only the low word is trusted there.
            const sizeLow = paddedUnsigned(fields, at + CFB_ENTRY.size, 4);
            const sizeHigh = sectorShift === 9 ? 0
                : paddedUnsigned(fields, at + CFB_ENTRY.sizeHigh, 4);
            raw.push({
                name,
                type: paddedUnsigned(fields, at + CFB_ENTRY.type, 1),
                left: paddedUnsigned(fields, at + CFB_ENTRY.left, 4),
                right: paddedUnsigned(fields, at + CFB_ENTRY.right, 4),
                child: paddedUnsigned(fields, at + CFB_ENTRY.child, 4),
                clsid: guidAt(at + CFB_ENTRY.clsid),
                stateBits: paddedUnsigned(fields, at + CFB_ENTRY.stateBits, 4),
                created: paddedBigUnsigned(fields, at + CFB_ENTRY.created),
                modified: paddedBigUnsigned(fields, at + CFB_ENTRY.modified),
                start: paddedUnsigned(fields, at + CFB_ENTRY.start, 4),
                size: sizeHigh === 0 ? sizeLow : Number.MAX_SAFE_INTEGER,
            });
        }
    }
    if (raw.length === 0 || raw[0].type !== TYPE_ROOT)
    {
        return null;
    }

    // Map mini sectors through the root's regular sectors. There is no
    // reason to retain a second copy of all short streams during parsing.
    const miniSize = raw[0].size;
    const miniSectors = miniSize ? sectorIndex(raw[0].start) : new Uint32Array(0);
    const miniFatChain = sectorIndex(paddedUnsigned(fields, CFB_HEADER.miniFatStart, 4));
    if (!miniSectors || miniSectors.length * sectorSize < miniSize || !miniFatChain)
    {
        return null;
    }
    const miniFat = new Uint32Array(miniFatChain.length * entriesPerFatSector);
    const miniFatBytes = new Uint8Array(miniFat.buffer);
    miniFatChain.forEach((sector, index)=>{
        copy(sectorOffset(sector), sectorSize, miniFatBytes, index * sectorSize);
    });
    const miniSectorCount = Math.floor(miniSize / MINI_SECTOR_SIZE);

    /** @param {number} first @param {number} size @returns {Uint8Array | null} */
    const readMiniChain = (first, size)=>{
        if (size === 0)
        {
            return new Uint8Array(0);
        }
        if (chainLength(miniFat, first, miniSectorCount) * MINI_SECTOR_SIZE < size)
        {
            return null;
        }
        const out = new Uint8Array(size);
        let sector = first;
        for (let done = 0; done < size; done += MINI_SECTOR_SIZE)
        {
            const offset = sector * MINI_SECTOR_SIZE;
            const physical = miniSectors[Math.floor(offset / sectorSize)];
            const at = sectorOffset(physical) + offset % sectorSize;
            const take = Math.min(MINI_SECTOR_SIZE, size - done);
            copy(at, take, out, done);
            sector = miniFat[sector];
        }
        return out;
    };

    const visited = new Set();
    /**
     * Builds the entry for one directory slot, with its subtree. Siblings
     * are the red-black tree's left and right; a storage's children hang off
     * `child`. Every index is checked against the directory and against what
     * was already visited, so a damaged file cannot recurse forever.
     *
     * @param {number} index
     * @returns {CfbEntry | null}
     */
    const build = index=>{
        const entry = raw[index];
        if (!entry || visited.has(index) || entry.type === TYPE_UNALLOCATED)
        {
            return null;
        }
        visited.add(index);
        const kind = entry.type === TYPE_STREAM ? 'stream' : 'storage';
        const built = createEntry(index === 0 ? ROOT_NAME : entry.name, kind);
        built.clsid = entry.clsid;
        built.stateBits = entry.stateBits;
        built.created = entry.created;
        built.modified = entry.modified;
        if (kind === 'stream')
        {
            const data = entry.size < MINI_STREAM_CUTOFF
                ? readMiniChain(entry.start, entry.size)
                : readChain(entry.start, entry.size);
            if (!data)
            {
                return null;
            }
            built.data = data;
        }
        else if (entry.child !== NOSTREAM)
        {
            if (!collect(entry.child, built.children))
            {
                return null;
            }
        }
        return built;
    };

    /**
     * Walks one storage's sibling tree into its children map.
     *
     * @param {number} index @param {Map<string, CfbEntry>} into
     * @returns {boolean}
     */
    const collect = (index, into)=>{
        /** @type {number[]} */
        const stack = [index];
        while (stack.length > 0)
        {
            const at = /** @type {number} */ (stack.pop());
            if (at === NOSTREAM)
            {
                continue;
            }
            const entry = raw[at];
            if (!entry || visited.has(at))
            {
                return false;
            }
            const built = build(at);
            if (!built)
            {
                return false;
            }
            into.set(nameKey(built.name), built);
            stack.push(entry.left, entry.right);
        }
        return true;
    };

    return build(0);
}

/**
 * Writes a tree of entries as a version 3 compound file, through the writer
 * every docfile here is written with: each entry's class, state bits and
 * times as it holds them.
 *
 * @param {CfbEntry} root
 * @returns {Uint8Array}
 * @throws {import('../common/compound-writer.js').CompoundWriteError} for a name
 *         the format cannot hold
 */
export function serializeCompoundFile(root){
    return planCompoundFile(root).bytes();
}

/** @param {CfbEntry} root */
export function planCompoundFile(root){
    return planCompound(/** @type {WriteStorage} */ (writeNode(root)));
}

/**
 * @param {CfbEntry} entry
 * @returns {import('../common/compound-writer.js').WriteNode}
 */
function writeNode(entry){
    const info = {
        name: entry.name, clsid: entry.clsid, stateBits: entry.stateBits,
        created: entry.created, modified: entry.modified,
    };
    return entry.kind === 'stream'
        ? { ...info, kind: 'stream', source: memorySource(entry.data) }
        : { ...info, kind: 'storage', children: [...entry.children.values()].map(writeNode) };
}
