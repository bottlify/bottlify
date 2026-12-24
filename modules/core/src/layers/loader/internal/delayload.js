/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Delay-loaded imports: the libraries a program says it may never need.
 *
 * The tables are shaped exactly like the ordinary import directory -- a name
 * table saying what is wanted and an address table to write answers into -- and
 * are reported in the same shape, so a caller can bind them the same way.
 *
 * What is different is one bit. `Attributes` bit 0 says whether the addresses in
 * a descriptor are RVAs or virtual addresses, and linkers of the era this
 * matters for emit virtual addresses with the bit clear. Reading a virtual
 * address as an RVA does not fail: it lands the whole table at a plausible
 * offset inside the image and binds nonsense, and the program discovers it much
 * later, in a function that resolved to whatever happened to be there. So the
 * bit is honoured rather than assumed, and every address is reported as an RVA
 * whichever way it was stored.
 *
 * Nothing here arranges for a guest to call back into a helper of ours when a
 * slot is first used, and no caller should design for that: a program that
 * delay-loads generally carries its own helper, resolves names by walking the
 * library's export directory itself, and rejects anything outside that
 * library's image bounds. Binding these tables up front, before the program
 * runs, is what this tree does and it sidesteps that entirely. What it gives up
 * is the point of delay loading -- a library that would never have been touched
 * now has to exist -- which is the right trade while the alternative is a
 * program that cannot find a function at all.
 */

import { DIR_BASERELOC, guestDirectory, readMapped, spaceOf } from './pe.js';
import { utf8 } from '../../../system/text.js';

const DIR_DELAY_IMPORT = 13;

/** Attributes bit 0: the addresses in this descriptor are RVAs, not VAs. */
const DELAY_ATTR_RVA_BASED = 1;

/** Eight dwords, ending in an all-zero one. */
const DESCRIPTOR_SIZE = 32;

/** The longest name read: a library's or an import's. */
const MAX_NAME = 512;

/**
 * @typedef {Object} DelayLoadedDll
 * @property {string} dll
 * @property {boolean} rvaBased        How this descriptor stored its addresses.
 * @property {number} moduleHandleRva  Where the loaded library's handle is cached.
 * @property {import('./pe.js').ImportEntry[]} entries
 */

/**
 * Reads the delay-load directory.
 *
 * @param {Uint8Array | import('./pe.js').FileBytes} bytes  The raw file (not the mapped image).
 * @param {import('./pe.js').PeImage} image
 * @returns {DelayLoadedDll[]}
 */
export function readDelayImports(bytes, image){
    // Read as the image maps it: a packed library's directory is in the part
    // of a section its unpacker fills, zero until then, so it lists nothing.
    /** @param {number} rva */
    const field = rva=>new DataView(readMapped(bytes, image, rva, 4).buffer).getUint32(0, true);
    /** @param {number} rva */
    const cString = rva=>{
        const text = readMapped(bytes, image, rva, MAX_NAME);
        const end = text.indexOf(0);
        return utf8.decode(text.subarray(0, end < 0 ? MAX_NAME : end));
    };

    return parseDelayImports(image, field, cString);
}

/**
 * @param {import('./pe.js').PeImage} image
 * @param {(rva: number) => number} field
 * @param {(rva: number) => string} cString
 * @param {(rva: number) => number} [virtual] Legacy VA fields before relocation.
 * @returns {DelayLoadedDll[]}
 */
function parseDelayImports(image, field, cString, virtual = field){
    const directory = image.directories[DIR_DELAY_IMPORT];
    if (!directory || directory.size === 0 || directory.address === 0)
    {
        return [];
    }

    /** @type {DelayLoadedDll[]} */
    const result = [];
    for (let at = directory.address; ; at += DESCRIPTOR_SIZE)
    {
        const attributes = field(at);
        const rvaBased = (attributes & DELAY_ATTR_RVA_BASED) !== 0;
        const word = rvaBased ? field : virtual;
        const nameField = word(at + 4);
        const moduleField = word(at + 8);
        const iatField = word(at + 12);
        const intField = word(at + 16);
        if (attributes === 0 && nameField === 0 && iatField === 0 && intField === 0)
        {
            break;
        }

        const toRva = (/** @type {number} */ address)=>
            rvaBased || address === 0 ? address : address - image.imageBase >>> 0;

        const iatRva = toRva(iatField);
        const nameTableRva = toRva(intField);

        // A descriptor with no name table imports nothing by name: it is bound
        // entirely through its bound table, which nothing here reads.
        const entries = nameTableRva === 0
            ? []
            : readNameTable({ field, word, cString, toRva, nameTableRva, iatRva,
                width: image.bits === 64 ? 8 : 4 });

        result.push({
            dll: cString(toRva(nameField)),
            rvaBased,
            moduleHandleRva: toRva(moduleField),
            entries,
        });
    }
    return result;
}

/**
 * When both bases fit, or a relocated name looks like an ordinal, consult the
 * mapped fixups for this slot. A moved image may have no fixup for a given VA.
 * @param {import('./pe.js').PeImage} image @param {number | undefined} loaded
 * @param {(rva: number) => number} field
 * @param {(rva: number) => number} half
 * @returns {(rva: number) => number}
 */
function legacyWords(image, loaded, field, half){
    const directory = image.directories[DIR_BASERELOC];
    if (!directory?.size)
    {
        return field;
    }
    // Older callers supply only the mapping. Its header holds the new ImageBase.
    const base = loaded ?? field(image.peOffset + 24 + (image.bits === 64 ? 24 : 28));
    if (base === image.imageBase)
    {
        return field;
    }
    const end = Math.min(image.sizeOfImage, directory.address + directory.size);
    /** @param {number} slot */
    const moved = slot=>{
        for (let block = directory.address; block + 8 <= end;)
        {
            const page = field(block);
            const size = field(block + 4);
            if (size < 8 || block + size > end)
            {
                break;
            }
            if (slot >= page && slot < page + 4096)
            {
                for (let at = block + 8; at + 2 <= block + size; at += 2)
                {
                    const entry = half(at);
                    const kind = entry >>> 12;
                    if ((kind === 3 || kind === 10) && page + (entry & 0xfff) === slot)
                    {
                        return true;
                    }
                }
            }
            block += size;
        }
        return false;
    };
    return slot=>{
        const value = field(slot);
        if (!value || (value - base >>> 0) >= image.sizeOfImage)
        {
            return value;
        }
        const ambiguous = (value - image.imageBase >>> 0) < image.sizeOfImage || value >= 2 ** 31;
        return !ambiguous || moved(slot) ? value - base + image.imageBase >>> 0 : value;
    };
}

/**
 * A mapped image's delay-loaded imports.
 *
 * @param {Parameters<typeof bindDelayImports>[0]} mapped
 * @returns {DelayLoadedDll[]}
 */
export function mappedDelayImports(mapped){
    const { image } = mapped;
    if (!image.directories[DIR_DELAY_IMPORT]?.size)
    {
        return [];
    }
    const { guest, at: origin } = spaceOf(mapped);
    const { field, name } = guestDirectory(guest, image, origin);
    const virtual = legacyWords(image, mapped.base, field, rva=>field(rva, 2));
    return parseDelayImports(image, field, rva=>name(rva, MAX_NAME), virtual);
}

/**
 * Writes resolved addresses into an already-mapped image's delay-load address
 * tables, the way `bindImports` does for the ordinary directory.
 *
 * Same contract, deliberately: the same resolver answers both directories, an
 * import nothing claims is recorded rather than refused, and `missing` is the
 * chance to put a stub where a call to it would otherwise land.
 *
 * The descriptor's module-handle slot is left alone. Its only reader is the
 * program's own helper, and the helper is only reached through an address-table
 * slot that still holds the thunk the linker put there -- which, once this has
 * run, no slot does. There is also nothing honest to write in it: what a
 * resolver hands back is an address per import, not a base per library, so any
 * value here would be invented, and a program that later passes it to
 * `FreeLibrary` or `GetProcAddress` would be handed the invention. Zero, which
 * is what the linker wrote, at least means "not loaded".
 *
 * A library of which nothing at all resolves is not here yet, and is left to
 * the program: its slots keep the linker's thunks, so the first call goes
 * through the program's own helper, which loads it as Windows would at that
 * moment -- from the path its notification hook names, the directories set
 * by then -- through LoadLibrary and GetProcAddress, or fails as the program
 * expects. It is reported as unresolved all the same.
 *
 * @param {import('./image.js').Mapped & { base?: number }} mapped
 * @param {(dll: string, name: string | null, ordinal: number | null) => number | null}
 *        resolveImport
 * @param {(dll: string, name: string | null, ordinal: number | null) => number | null}
 *        [missing]  Where a call to an import nothing claims should land.
 * @returns {string[]} what nothing claimed, as "dll!name"
 */
export function bindDelayImports(mapped, resolveImport, missing){
    const { image } = mapped;
    const imports = mappedDelayImports(mapped);
    const { guest, at: origin } = spaceOf(mapped);
    /** @type {string[]} */
    const unresolved = [];
    // A PE32+ slot is a pointer eight bytes wide, as an ordinary import's is, the address
    // whole: an entry past 4 GiB (an image in a space) keeps its upper half, and
    // a dword some bitwise operator made negative is the address it names.
    /** @param {number} at @param {number} address */
    const setSlot = (at, address)=>(image.bits === 64
        ? guest.set64(origin + at, BigInt(address < 0 ? address >>> 0 : address))
        : guest.set32(origin + at, address >>> 0));

    for (const { dll, entries } of imports)
    {
        const addresses = entries.map(entry=>resolveImport(dll, entry.name, entry.ordinal));
        if (addresses.every(address=>address === null))
        {
            unresolved.push(...entries.map(entry=>`${dll}!${entry.name ?? `#${entry.ordinal}`}`));
            continue;
        }
        for (const [index, entry] of entries.entries())
        {
            const address = addresses[index];
            if (address === null)
            {
                unresolved.push(`${dll}!${entry.name ?? `#${entry.ordinal}`}`);
                const stub = missing?.(dll, entry.name, entry.ordinal) ?? null;
                if (stub !== null)
                {
                    setSlot(entry.iatRva, stub);
                }
                continue;
            }
            setSlot(entry.iatRva, address);
        }
    }
    return unresolved;
}

/**
 * Walks one descriptor's name table into the shape `readImports` reports.
 *
 * @param {Object} options
 * @param {(rva: number) => number} options.field
 * @param {(rva: number) => number} options.word
 * @param {(rva: number) => string} options.cString
 * @param {(address: number) => number} options.toRva
 * @param {number} options.nameTableRva
 * @param {number} options.iatRva
 * @param {4 | 8} options.width  A thunk's size: eight bytes in PE32+, its
 *        ordinal flag the top bit of the quadword.
 * @returns {import('./pe.js').ImportEntry[]}
 */
function readNameTable({ field, word, cString, toRva, nameTableRva, iatRva, width }){
    /** @type {import('./pe.js').ImportEntry[]} */
    const entries = [];
    for (let index = 0; ; index++)
    {
        const at = nameTableRva + index * width;
        const thunk = word(at);
        const high = width === 8 ? field(at + 4) : thunk;
        if (thunk === 0 && high === 0)
        {
            break;
        }
        if ((high & 0x80000000) !== 0)
        {
            entries.push({ name: null, ordinal: thunk & 0xffff, iatRva: iatRva + index * width });
            continue;
        }
        // IMAGE_IMPORT_BY_NAME, reached the same way an ordinary import is: a
        // hint word, then a zero-terminated name.
        entries.push({
            name: cString(toRva(thunk) + 2),
            ordinal: null,
            iatRva: iatRva + index * width,
        });
    }
    return entries;
}
