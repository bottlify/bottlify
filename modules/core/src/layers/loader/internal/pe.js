/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { utf8 } from '../../../system/text.js';
import { bufferPort } from '../../../system/port.js';

/**
 * PE32 and PE32+ parsing: headers, sections, imports, base relocations.
 *
 * Pure functions over a byte array — nothing here touches guest memory. Mapping
 * an image is a separate step (image.js) so the parsing can be tested against a
 * real executable without an engine.
 */

const DOS_MAGIC = 0x5a4d; // "MZ"
const PE_SIGNATURE = 0x00004550; // "PE\0\0"
const MACHINE_I386 = 0x014c;
const MACHINE_AMD64 = 0x8664;
const PE32_MAGIC = 0x010b;
const PE32_PLUS_MAGIC = 0x020b;
/** The COFF characteristic that says an image's relocations were taken out. */
const IMAGE_FILE_RELOCS_STRIPPED = 0x0001;

/** Data directory indices we care about. */
export const DIR_EXPORT = 0;
export const DIR_IMPORT = 1;
export const DIR_EXCEPTION = 3;
export const DIR_BASERELOC = 5;

/** Section characteristics. */
/** The COFF characteristic that marks an image as a library rather than a program. */
const IMAGE_FILE_DLL = 0x2000;
/** The image handles addresses past 2 GiB: given them on a 64-bit Windows. */
const IMAGE_FILE_LARGE_ADDRESS_AWARE = 0x0020;

const SECTION_MEM_EXECUTE = 0x20000000;
/** The page an image is mapped in units of. */
const PAGE_SIZE = 0x1000;
const SECTION_MEM_READ = 0x40000000;
const SECTION_MEM_WRITE = 0x80000000;

/**
 * @typedef {Object} PeSection
 * @property {string} name
 * @property {number} virtualAddress  RVA the section is mapped at.
 * @property {number} virtualSize     Size once mapped; the tail beyond rawSize is zero-filled.
 * @property {number} rawOffset       File offset of its bytes.
 * @property {number} rawSize
 * @property {boolean} readable
 * @property {boolean} writable
 * @property {boolean} executable
 * @property {number} characteristics  The header's IMAGE_SCN_* bits.
 */

/**
 * @typedef {Object} PeImage
 * @property {32 | 64} bits            PE32 (i386) or PE32+ (x86-64).
 * @property {number} peOffset         Where the PE signature is (e_lfanew).
 * @property {number} imageBase        Preferred load address.
 * @property {number} entryPointRva
 * @property {number} timeDateStamp    The linker's build timestamp, from the COFF header.
 * @property {number} sizeOfImage      SizeOfImage rounded up to the page: the span mapped.
 * @property {number} sectionAlignment
 * @property {number} fileAlignment
 * @property {number} optionalHeaderSize  SizeOfOptionalHeader: the fields past it are the
 *                                     file's bytes, read as Windows reads them, but the data
 *                                     directories only count as far as it reaches.
 * @property {number} sizeOfHeaders
 * @property {number} subsystem
 * @property {number} stackReserve     How much stack the program was linked to expect.
 * @property {number} stackCommit
 * @property {boolean} relocatable     Whether it may be placed away from its base: it carries
 *                                     relocations, needs none (x86-64), or holds no address.
 * @property {boolean} [relocsStripped]  IMAGE_FILE_RELOCS_STRIPPED: it may never be moved. An
 *                                     image without relocations and without this flag is
 *                                     moved, nothing fixed up, when its base is taken, as
 *                                     Windows' loader moves one (`placeLibrary`).
 * @property {boolean} [dynamicBase]   Linked for ASLR (DYNAMIC_BASE).
 * @property {boolean} library         A DLL, as against a program: only a DLL's imports
 *                                     are resolved and its entry point run when one is
 *                                     loaded by LoadLibrary.
 * @property {boolean} largeAddressAware  Linked /LARGEADDRESSAWARE: on 64-bit Windows a
 *                                     32-bit process of it is given addresses up to 4 GiB.
 * @property {PeSection[]} sections
 * @property {{ address: number, size: number }[]} directories
 */

/** The signature of a 16-bit "new executable" header, 'NE'. */
const NE_SIGNATURE = 0x454e;
/** NE's target operating system byte, in its header. */
const NE_EXETYPE = 0x36;

/**
 * What kind of file an MZ file's headers say it is, before it is read as a PE:
 * 'not-mz' for none at all, 'unreadable' for a new header that is not in the
 * file or carries no signature it knows, 'ne' (with its target system) for a
 * 16-bit one, 'pe' for a PE image - with `bits` from its optional header's
 * magic, null when the magic is neither, and its Subsystem (null past the
 * file's end). What a section refuses an image with follows from it
 * (kernel32/mapping.js).
 *
 * @param {Uint8Array} bytes
 * @returns {{ kind: 'not-mz' | 'unreadable' } | { kind: 'ne', system: number }
 *     | { kind: 'pe', bits: 32 | 64 | null, machine: number, subsystem: number | null }}
 */
export function imageKind(bytes){
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes.length < 2 || view.getUint16(0, true) !== DOS_MAGIC)
    {
        return { kind: 'not-mz' };
    }
    const at = bytes.length >= 0x40 ? view.getUint32(0x3c, true) : -1;
    if (at < 0 || at + 4 > bytes.length)
    {
        return { kind: 'unreadable' };
    }
    if (view.getUint16(at, true) === NE_SIGNATURE)
    {
        return { kind: 'ne', system: at + NE_EXETYPE < bytes.length ? bytes[at + NE_EXETYPE] : 0 };
    }
    if (view.getUint32(at, true) !== PE_SIGNATURE || at + 26 > bytes.length)
    {
        return { kind: 'unreadable' };
    }
    const magic = view.getUint16(at + 24, true);
    // The optional header's Subsystem, at one offset in both widths.
    const subsystem = at + 24 + 70 <= bytes.length ? view.getUint16(at + 24 + 68, true) : null;
    return { kind: 'pe', machine: view.getUint16(at + 4, true),
        bits: magic === PE32_MAGIC ? 32 : magic === PE32_PLUS_MAGIC ? 64 : null, subsystem };
}

/**
 * Parses the headers of a PE image: a 32-bit one, or with `wide` a 64-bit
 * (PE32+, x86-64) one too. Without it a 64-bit image is refused as before, so
 * nothing that loads into a 32-bit process takes one.
 *
 * `bits` is the machine of the process the image is for, and only that one is
 * taken: an image of the other is refused with `code` 'BAD_EXE_FORMAT', which
 * is what LoadLibrary answers for it on Windows (ERROR_BAD_EXE_FORMAT). Every
 * image mapped into a process is parsed this way; `wide` is for reading one
 * that is not mapped (its resources, its version, its imports).
 *
 * @param {Uint8Array | FileBytes} bytes
 * @param {{ wide?: boolean, bits?: 32 | 64 }} [options]
 * @returns {PeImage}
 */
export function parsePe(bytes, { wide = false, bits: processBits } = {}){
    const image = parseHeaders(headersOf(bytes), wide || processBits !== undefined);
    if (processBits !== undefined && image.bits !== processBits)
    {
        throw Object.assign(new Error(`${image.bits === 64 ? 'an x86-64' : 'an i386'} image`
            + ` does not load into a ${processBits}-bit process`), { code: 'BAD_EXE_FORMAT' });
    }
    return image;
}

/**
 * A file read by offset where it lies: `at` answers `length` bytes from `offset`, fewer
 * past its end; `length` is its size. Bytes of the host's own are one (`fileBytes`); a
 * file of the volume read in place another, with no host array the size of the file.
 *
 * @typedef {{ length: number, at: (offset: number, length: number) => Uint8Array }} FileBytes
 */

/**
 * A file as `FileBytes`, bytes of the host's own read where they are.
 *
 * @param {Uint8Array | FileBytes} file @returns {FileBytes}
 */
export const fileBytes = file=>(file instanceof Uint8Array ? { length: file.length,
    at: (offset, length)=>file.subarray(offset, offset + length) } : file);

/** The most of a file read for its headers: the DOS stub, the PE headers, the section table. */
const HEADERS_MOST = 0x10000;

/**
 * The bytes of a file its headers lie in: itself where it is the host's, else as many as
 * its PE header, optional header and section table reach.
 *
 * @param {Uint8Array | FileBytes} file @returns {Uint8Array}
 */
function headersOf(file){
    if (file instanceof Uint8Array)
    {
        return file;
    }
    const head = file.at(0, 0x400);
    if (head.length < 0x40)
    {
        return head;
    }
    const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const peOffset = view.getUint32(0x3c, true);
    const coff = file.at(peOffset + 4, 20);
    const counts = new DataView(coff.buffer, coff.byteOffset, coff.byteLength);
    const end = coff.length < 20 ? peOffset + 0xf8
        : peOffset + 24 + counts.getUint16(16, true) + counts.getUint16(2, true) * 40;
    return file.at(0, Math.min(Math.max(end, 0x400), HEADERS_MOST));
}

/**
 * @param {Uint8Array} bytes @param {boolean} wide
 * @returns {PeImage}
 */
function parseHeaders(bytes, wide){
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    if (bytes.length < 0x40 || view.getUint16(0, true) !== DOS_MAGIC)
    {
        throw new Error('not a PE image: missing MZ signature');
    }
    const peOffset = view.getUint32(0x3c, true);
    if (peOffset + 0xf8 > bytes.length || view.getUint32(peOffset, true) !== PE_SIGNATURE)
    {
        throw new Error('not a PE image: missing PE signature');
    }

    const coff = peOffset + 4;
    const machine = view.getUint16(coff, true);
    if (machine !== MACHINE_I386 && !(wide && machine === MACHINE_AMD64))
    {
        throw Object.assign(new Error(`unsupported machine 0x${machine.toString(16)}: only i386`
            + `${wide ? ' and x86-64 are' : ' is'} supported`), { code: 'BAD_EXE_FORMAT' });
    }
    const bits = machine === MACHINE_AMD64 ? 64 : 32;
    const sectionCount = view.getUint16(coff + 2, true);
    const optionalSize = view.getUint16(coff + 16, true);

    const optional = coff + 20;
    if (view.getUint16(optional, true) !== (bits === 64 ? PE32_PLUS_MAGIC : PE32_MAGIC))
    {
        throw new Error(`unsupported image: a ${bits === 64 ? 'x86-64 one must be PE32+'
            : 'i386 one must be PE32'}`);
    }
    // PE32+ drops BaseOfData and widens ImageBase and the four stack and heap
    // sizes to eight bytes, which moves everything from the stack reserve on.
    /** @param {number} at a field PE32 has four bytes wide and PE32+ eight */
    const wideField = at=>(bits === 64 ? Number(view.getBigUint64(at, true))
        : view.getUint32(at, true));
    const tail = bits === 64 ? 16 : 0;

    // The directories end with the optional header the file says it has: one
    // cut short (SizeOfOptionalHeader below the full size) has no directory past
    // its end, whatever NumberOfRvaAndSizes and the bytes after it hold.
    const directoryCount = Math.max(0, Math.min(view.getUint32(optional + 92 + tail, true),
        Math.floor((optionalSize - 96 - tail) / 8)));
    /** @type {{ address: number, size: number }[]} */
    const directories = [];
    for (let i = 0; i < directoryCount; i++)
    {
        const at = optional + 96 + tail + i * 8;
        directories.push({ address: view.getUint32(at, true), size: view.getUint32(at + 4, true) });
    }

    /** @type {PeSection[]} */
    const sections = [];
    const sectionTable = optional + optionalSize;
    for (let i = 0; i < sectionCount; i++)
    {
        const at = sectionTable + i * 40;
        const characteristics = view.getUint32(at + 36, true);
        sections.push({
            name: utf8.decode(bytes.subarray(at, at + 8)).replace(/\0+$/, ''),
            virtualSize: view.getUint32(at + 8, true),
            virtualAddress: view.getUint32(at + 12, true),
            rawSize: view.getUint32(at + 16, true),
            rawOffset: view.getUint32(at + 20, true),
            readable: (characteristics & SECTION_MEM_READ) !== 0,
            writable: (characteristics & SECTION_MEM_WRITE) !== 0,
            executable: (characteristics & SECTION_MEM_EXECUTE) !== 0,
            characteristics,
        });
    }

    const relocDirectory = directories[DIR_BASERELOC];
    const characteristics = view.getUint16(coff + 18, true);
    return {
        bits,
        peOffset,
        imageBase: bits === 64 ? wideField(optional + 24) : view.getUint32(optional + 28, true),
        entryPointRva: view.getUint32(optional + 16, true),
        // Fourth COFF field, right after the two the machine check already
        // read: machine (2 bytes), section count (2), then this.
        timeDateStamp: view.getUint32(coff + 4, true),
        // Whole pages: the span the image occupies, which is what every reader
        // of it places, reserves and reads - one whose SizeOfImage ends inside
        // a page still holds that page, as Windows maps it.
        sizeOfImage: Math.ceil(view.getUint32(optional + 56, true) / PAGE_SIZE) * PAGE_SIZE,
        sectionAlignment: view.getUint32(optional + 32, true),
        fileAlignment: view.getUint32(optional + 36, true),
        optionalHeaderSize: optionalSize,
        sizeOfHeaders: view.getUint32(optional + 60, true),
        subsystem: view.getUint16(optional + 68, true),
        // What the linker reserved for the first thread. Not advice: a program
        // built against a megabyte will use a megabyte, and giving it less
        // fails as a read below the mapped stack rather than as a stack
        // overflow, somewhere unrelated to the code that asked for the space.
        stackReserve: wideField(optional + 72),
        stackCommit: wideField(optional + 72 + (bits === 64 ? 8 : 4)),
        // Plenty of pre-2000 executables ship without a relocation directory and
        // simply cannot be moved: every absolute address in them assumes ImageBase.
        // An x86-64 image addresses its own code and data relative to RIP and may
        // need no fixup at all: it is movable unless its relocations were stripped.
        relocatable: relocDirectory !== undefined && relocDirectory.size > 0
            || bits === 64 && (characteristics & IMAGE_FILE_RELOCS_STRIPPED) === 0
            || holdsNoAddress(characteristics, view.getUint32(optional + 16, true), sections,
                directories),
        relocsStripped: (characteristics & IMAGE_FILE_RELOCS_STRIPPED) !== 0,
        library: (characteristics & IMAGE_FILE_DLL) !== 0,
        largeAddressAware: (characteristics & IMAGE_FILE_LARGE_ADDRESS_AWARE) !== 0,
        // IMAGE_DLLCHARACTERISTICS_DYNAMIC_BASE: linked to be placed anywhere (ASLR), which
        // Windows does with a program as with a library.
        dynamicBase: (view.getUint16(optional + 70, true) & 0x40) !== 0,
        sections,
        directories,
    };
}

/** The directories that hold virtual addresses rather than RVAs, or code's: import, TLS, load
 * config, the import address table, delay import. */
const ADDRESS_DIRECTORIES = [1, 9, 10, 12, 13];

/**
 * Whether a library holds no absolute address at all: no code (no entry point, no section that
 * executes) and none of the directories that store addresses - a library of resources, which a
 * program reaches by RVA. With nothing to fix up it runs at any base, so it is movable though it
 * carries no relocation directory: placed at its preferred base, a resource library linked for
 * 0x10000000 grew every process that loaded one - the .NET Framework 4 setup's
 * SetupResources.dll, five pages - from 256 MiB of memory to 512, the memory being as large as
 * the highest address it holds.
 *
 * @param {number} characteristics @param {number} entryPointRva
 * @param {{ executable: boolean }[]} sections
 * @param {{ address: number, size: number }[]} directories
 */
function holdsNoAddress(characteristics, entryPointRva, sections, directories){
    return (characteristics & IMAGE_FILE_DLL) !== 0 && entryPointRva === 0
        && !sections.some(section=>section.executable)
        && ADDRESS_DIRECTORIES.every(index=>!directories[index] || directories[index].size === 0);
}

/**
 * @typedef {Object} ImportEntry
 * @property {string | null} name  Null when imported by ordinal.
 * @property {number | null} ordinal
 * @property {number} iatRva       Where the resolved address must be written.
 */

/**
 * @typedef {Object} ImportedDll
 * @property {string} dll
 * @property {ImportEntry[]} entries
 */

/**
 * Reads the import directory.
 *
 * The lookup table (ILT) describes what is imported; the address table (IAT) is
 * where the loader writes the resolved addresses. They start out identical, so
 * an image whose ILT is absent — some linkers omit it — is read through its IAT
 * instead, before anything has overwritten it.
 *
 * @param {Uint8Array | FileBytes} bytes  The raw file (not the mapped image).
 * @param {PeImage} image
 * @returns {ImportedDll[]}
 */
export function readImports(bytes, image){
    const directory = image.directories[DIR_IMPORT];
    if (!directory || directory.size === 0)
    {
        return [];
    }

    const file = fileBytes(bytes);
    const view = { getUint32: (/** @type {number} */ at)=>u32At(file, at) };
    const fileOffset = (/** @type {number} */ rva)=>rvaToFileOffset(image, rva);

    // A thunk is a pointer: eight bytes in PE32+, its ordinal flag the top bit.
    const width = image.bits === 64 ? 8 : 4;
    /** @param {number} at @returns {{ zero: boolean, ordinal: boolean, low: number }} */
    const thunkAt = at=>{
        const low = view.getUint32(at);
        const high = width === 8 ? view.getUint32(at + 4) : 0;
        return width === 8
            ? { zero: low === 0 && high === 0, ordinal: (high & 0x80000000) !== 0, low }
            : { zero: low === 0, ordinal: (low & 0x80000000) !== 0, low };
    };
    /** @type {ImportedDll[]} */
    const result = [];
    for (let descriptor = fileOffset(directory.address); ; descriptor += 20)
    {
        const iltRva = view.getUint32(descriptor);
        const nameRva = view.getUint32(descriptor + 12);
        const iatRva = view.getUint32(descriptor + 16);
        if (iltRva === 0 && nameRva === 0 && iatRva === 0)
        {
            break;
        }

        /** @type {ImportEntry[]} */
        const entries = [];
        const thunkRva = iltRva !== 0 ? iltRva : iatRva;
        for (let i = 0; ; i++)
        {
            const thunk = thunkAt(fileOffset(thunkRva + i * width));
            if (thunk.zero)
            {
                break;
            }
            if (thunk.ordinal)
            {
                entries.push({ name: null, ordinal: thunk.low & 0xffff,
                    iatRva: iatRva + i * width });
            }
            else
            {
                // IMAGE_IMPORT_BY_NAME: a hint word followed by a zero-terminated name.
                entries.push({
                    name: nameAt(file, fileOffset(thunk.low & 0x7fffffff) + 2),
                    ordinal: null,
                    iatRva: iatRva + i * width,
                });
            }
        }
        result.push({ dll: nameAt(file, fileOffset(nameRva)), entries });
    }
    return result;
}

/**
 * What a library says it provides.
 *
 * @typedef {Object} ExportedName
 * @property {string | null} name    Null for an export with an ordinal only.
 * @property {number} ordinal        Absolute, with the directory's base applied.
 * @property {number} rva            Where the function is, relative to the image.
 * @property {string | null} forwards
 *           "OTHERDLL.Name" when this export is not code here at all but a
 *           redirection to another library, and null otherwise.
 */

/**
 * The longest export name read: a name is code's identifier, and one without
 * its terminator in this much is a table that is not one.
 */
const EXPORT_NAME_MOST = 4096;

/**
 * Reads an export directory through `read`, the file or the mapped image by
 * RVA: what an image provides, by name and by ordinal.
 *
 * Both are needed and neither substitutes for the other. An import descriptor
 * may name a function or give only an ordinal, and a program that resolves at
 * runtime may ask either way -- the two are separate tables here because they
 * are separate tables in the file, joined only by an index.
 *
 * A forwarder is the case that is easy to miss and expensive to miss: an export
 * whose address falls *inside the export directory itself* is not a function but
 * a string naming another library's export. Treating that string's address as
 * code puts the guest on ASCII, which is a fault a long way from its cause.
 *
 * A directory whose counts, tables or names fall outside the image is refused,
 * with the reason, and never thrown over: Windows reads an image's exports only
 * when something asks for one, from the mapping, and an executable may carry
 * its table encoded until its own code has written it out in place.
 *
 * @param {(rva: number, length: number) => Uint8Array | null} read  null outside the image
 * @param {{ address: number, size: number } | undefined} directory
 * @returns {{ name: string | null, exports: ExportedName[], refused: string | null }}
 */
export function parseExportDirectory(read, directory){
    if (!directory || directory.size === 0)
    {
        return { name: null, exports: [], refused: null };
    }
    /** @param {string} why */
    const refuse = why=>({ name: null, exports: [], refused: why });
    const head = read(directory.address, 40);
    if (head === null)
    {
        return refuse('the directory lies outside the image');
    }
    const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const nameRva = view.getUint32(12, true);
    const ordinalBase = view.getUint32(16, true);
    const functionCount = view.getUint32(20, true);
    const nameCount = view.getUint32(24, true);
    /**
     * A table of `count` entries `width` bytes wide at `rva`, as a view.
     * @param {number} rva @param {number} count @param {number} width
     */
    const table = (rva, count, width)=>{
        const bytes = count === 0 ? new Uint8Array(0) : read(rva, count * width);
        return bytes && new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    };
    const functions = table(view.getUint32(28, true), functionCount, 4);
    const names = table(view.getUint32(32, true), nameCount, 4);
    const ordinals = table(view.getUint32(36, true), nameCount, 2);
    if (functions === null)
    {
        return refuse(`its address table (${functionCount} functions) lies outside the image`);
    }
    // A name table that points nowhere leaves every export reachable by its
    // ordinal, as the loader would find it.
    const named = names !== null && ordinals !== null;
    /** @param {number} rva @returns {string | null} */
    const cString = rva=>{
        for (let length = 64; length <= EXPORT_NAME_MOST; length *= 4)
        {
            const bytes = read(rva, length) ?? read(rva, 1);
            if (bytes === null)
            {
                return null;
            }
            const end = bytes.indexOf(0);
            if (end >= 0)
            {
                return utf8.decode(bytes.subarray(0, end));
            }
            if (bytes.length < length)
            {
                return null;
            }
        }
        return null;
    };

    // Names are attached to slots afterwards: the ordinal table is the join, and
    // a slot no name points at is exported by ordinal alone.
    /** @type {Map<number, string>} */
    const namesBySlot = new Map();
    for (let index = 0; index < (named ? nameCount : 0); index++)
    {
        const name = cString(/** @type {DataView} */ (names).getUint32(index * 4, true));
        // A name that points nowhere names nothing; the rest still do.
        if (name !== null)
        {
            namesBySlot.set(/** @type {DataView} */ (ordinals).getUint16(index * 2, true), name);
        }
    }

    const end = directory.address + directory.size;
    /** @type {ExportedName[]} */
    const exports = [];
    for (let slot = 0; slot < functionCount; slot++)
    {
        const rva = functions.getUint32(slot * 4, true);
        if (rva === 0)
        {
            continue; // A hole in the ordinal space, not an export.
        }
        const forwards = rva >= directory.address && rva < end ? cString(rva) : null;
        exports.push({
            name: namesBySlot.get(slot) ?? null,
            ordinal: ordinalBase + slot,
            rva,
            forwards,
        });
    }

    return {
        name: nameRva === 0 ? null : cString(nameRva),
        exports,
        refused: null,
    };
}

/**
 * Reads the export directory out of the raw file (`parseExportDirectory`).
 *
 * @param {Uint8Array | FileBytes} bytes  The raw file (not the mapped image).
 * @param {PeImage} image
 * @returns {{ name: string | null, exports: ExportedName[], refused: string | null }}
 */
export function readExports(bytes, image){
    const file = fileBytes(bytes);
    return parseExportDirectory((rva, length)=>{
        let at;
        try
        {
            at = rvaToFileOffset(image, rva);
        }
        catch {
            return null;
        }
        // A read may end past the section's bytes in the file but not past the file.
        return at < file.length ? file.at(at, length) : null;
    }, image.directories[DIR_EXPORT]);
}

/**
 * Where a mapped image lies: a port and the address of its first byte. An
 * image laid out in guest memory is its port at its base; bytes of the host's
 * own (a test, a file read as an image) are a port over them at 0.
 *
 * @typedef {{ guest: import('../../../system/port.js').Port, at: number }} ImageSpace
 */

/**
 * @param {Uint8Array | { bytes?: Uint8Array, guest?: import('../../../system/port.js').Port,
 *     at?: number }} mapped
 * @returns {ImageSpace}
 */
export function spaceOf(mapped){
    if (mapped instanceof Uint8Array)
    {
        return { guest: bufferPort(mapped), at: 0 };
    }
    return mapped.guest ? { guest: mapped.guest, at: mapped.at ?? 0 }
        : { guest: bufferPort(/** @type {Uint8Array} */ (mapped.bytes)), at: 0 };
}

/**
 * Applies base relocations to an already-mapped image.
 *
 * Must run after the sections are in memory and before imports are bound: the
 * IAT addresses written by import resolution are final and must not be shifted
 * by a later relocation pass.
 *
 * @param {Uint8Array | ImageSpace} mapped  The mapped image, indexed by RVA.
 * @param {PeImage} image
 * @param {number} delta        actualBase - image.imageBase
 * @returns {number} how many fixups were applied
 */
export function applyRelocations(mapped, image, delta){
    if (delta === 0)
    {
        return 0;
    }
    const directory = image.directories[DIR_BASERELOC];
    // Movable with no directory: an x86-64 image that needs no fixup, one
    // that holds no absolute address at all (`holdsNoAddress`), or one whose
    // relocations are not marked stripped, which Windows' loader moves as it
    // lies.
    if ((!directory || directory.size === 0)
        && (image.relocatable || image.relocsStripped === false))
    {
        return 0;
    }
    if (!directory || directory.size === 0)
    {
        throw new Error(
            'image has no relocation directory and cannot be loaded away from its ImageBase');
    }

    const { guest, at: origin } = spaceOf(mapped);
    let applied = 0;
    let block = directory.address;
    const end = directory.address + directory.size;

    while (block < end)
    {
        const pageRva = guest.u32(origin + block);
        const blockSize = guest.u32(origin + block + 4);
        if (blockSize === 0)
        {
            break;
        }

        for (let at = block + 8; at < block + blockSize; at += 2)
        {
            const entry = guest.u16(origin + at);
            const type = entry >> 12;
            const offset = entry & 0x0fff;
            if (type === 0)
            {
                continue; // IMAGE_REL_BASED_ABSOLUTE: padding, skip
            }
            const target = origin + pageRva + offset;
            if (type === 3)
            {
                // IMAGE_REL_BASED_HIGHLOW: a 32-bit address.
                guest.set32(target, guest.u32(target) + delta >>> 0);
            }
            else if (type === 10)
            {
                // IMAGE_REL_BASED_DIR64: a 64-bit one.
                guest.set64(target, BigInt.asUintN(64, guest.u64(target) + BigInt(delta)));
            }
            else
            {
                throw new Error(`unsupported relocation type ${type}`);
            }
            applied++;
        }
        block += blockSize;
    }
    return applied;
}

/**
 * An image moved to `base`: its fixups applied, and the ImageBase of its
 * mapped header made `base`, as Windows leaves a moved image - code that
 * reads its own header's ImageBase (the CLR, to tell how far an image was
 * moved) finds where it is.
 *
 * @param {Uint8Array | ImageSpace} mapped  The mapped image, indexed by RVA.
 * @param {PeImage} image
 * @param {number} base
 * @param {number} [length]  The mapping's length: the array's where it is one.
 * @returns {number} how many fixups were applied
 */
export function relocateImage(mapped, image, base, length){
    length ??= mapped instanceof Uint8Array ? mapped.length : image.sizeOfImage;
    const applied = applyRelocations(mapped, image, base - image.imageBase);
    if (base !== image.imageBase && length >= 0x40)
    {
        const { guest, at } = spaceOf(mapped);
        // ImageBase: a dword at 28 into PE32's optional header, a quadword at 24
        // into PE32+'s.
        const optional = guest.u32(at + 0x3c) + 24;
        if (image.bits === 64 && optional + 32 <= length)
        {
            guest.set64(at + optional + 24, BigInt(base));
        }
        else if (image.bits !== 64 && optional + 32 <= length)
        {
            guest.set32(at + optional + 28, base >>> 0);
        }
    }
    return applied;
}

/**
 * `length` bytes at an RVA as the image maps them, read from the raw file:
 * a section's tail past its file data is zero, as the loader fills it. A
 * packer's section is mostly that tail, and a directory pointing into it
 * holds what the unpacker writes there at run time; read through the file
 * offset, it was the next section's bytes or past the end of the file.
 *
 * @param {Uint8Array | FileBytes} bytes  The raw file.
 * @param {PeImage} image @param {number} rva @param {number} length
 * @returns {Uint8Array}
 */
export function readMapped(bytes, image, rva, length){
    const file = fileBytes(bytes);
    const out = new Uint8Array(length);
    const section = image.sections.find(each=>rva >= each.virtualAddress
        && rva < each.virtualAddress + Math.max(each.virtualSize, each.rawSize));
    const at = rvaToFileOffset(image, rva);
    const end = Math.min(file.length,
        section ? section.rawOffset + section.rawSize : file.length);
    if (at < end)
    {
        out.set(file.at(at, Math.min(end, at + length) - at));
    }
    return out;
}

/**
 * Translates an RVA to an offset in the raw file.
 *
 * @param {PeImage} image
 * @param {number} rva
 * @returns {number}
 */
export function rvaToFileOffset(image, rva){
    for (const section of image.sections)
    {
        // A section occupies the larger of its two sizes: the tail past rawSize is
        // valid mapped memory (zero-filled), even though no bytes back it in the file.
        const span = Math.max(section.virtualSize, section.rawSize);
        if (rva >= section.virtualAddress && rva < section.virtualAddress + span)
        {
            return section.rawOffset + (rva - section.virtualAddress);
        }
    }
    if (rva < image.sizeOfHeaders)
    {
        return rva; // headers are mapped one-to-one
    }
    throw new Error(`RVA 0x${rva.toString(16)} is outside every section`);
}

/** The longest import name read. */
const NAME_MOST = 4096;

/**
 * The zero-terminated name at `offset`, read a piece at a time.
 *
 * @param {FileBytes} file @param {number} offset @returns {string}
 */
function nameAt(file, offset){
    for (let length = 64; ; length *= 4)
    {
        const text = file.at(offset, length);
        const end = text.indexOf(0);
        if (end >= 0 || text.length < length || length >= NAME_MOST)
        {
            return utf8.decode(text.subarray(0, end < 0 ? text.length : end));
        }
    }
}

/** The dword at `offset`, zero past the file's end. @param {FileBytes} file @param {number} offset */
const u32At = (file, offset)=>{
    const word = file.at(offset, 4);
    return word.length < 4 ? 0 : (word[0] | word[1] << 8 | word[2] << 16 | word[3] << 24) >>> 0;
};
